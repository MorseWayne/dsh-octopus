import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  extractFirstHeadingOrSummary,
  formatPriorRunProjectionMarkdown,
  MAX_BRIEF_TITLE_CHARS,
  MAX_DIRECTORY_BRIEFS,
  MAX_DIRECTORY_RUNS,
  MAX_SESSION_BRIEF_BYTES,
  MAX_SESSION_BRIEFS,
  redactDelegatedText,
  SESSION_OVERVIEW_FILENAME,
  validateBriefName,
  type DirectoryBriefEntry,
  type DirectoryRunEntry,
  type ResolvedRunContext,
  type SessionBriefMeta,
  type SessionBriefRecord,
} from '../../core/delegation-context.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import { sha256 } from '../../core/sha256.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';

const MAX_PROJECTED_RUNS_PER_SESSION = 24;
const INDEX_VERSION = 1;

interface PersistedBriefIndex {
  version: typeof INDEX_VERSION;
  briefs: SessionBriefMeta[];
}

export interface SessionRunSource {
  list(sessionId?: string): LocalAgentRunSnapshot[];
  get(runId: string, includeTranscript?: boolean): LocalAgentRunSnapshot | undefined;
  turnResult(runId: string, turn: number): LocalAgentTurnResult | undefined;
}

interface SessionState {
  loaded: boolean;
  briefs: Map<string, SessionBriefRecord>;
  projectedStamps: Map<string, string>;
  overviewStamp?: string;
}

function sessionHash(sessionId: string): string {
  return sha256(sessionId).slice(0, 24);
}

function atomicWritePrivate(targetPath: string, content: string): void {
  const dir = resolve(targetPath, '..');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new PreparationRefused('Refusing to overwrite non-regular session context file.');
  }
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function ensurePrivateDir(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new PreparationRefused('Session context directory is invalid.');
  }
  return realpathSync.native(dirPath);
}

function latestCompletedTurnForRun(
  run: LocalAgentRunSnapshot,
  tracker: Pick<SessionRunSource, 'turnResult'>,
): { turn: number; result: LocalAgentTurnResult } | undefined {
  const maxTurn = Math.max(1, run.turns ?? 1);
  for (let t = maxTurn; t >= 1; t--) {
    const res = tracker.turnResult(run.runId, t);
    if (res && res.status === 'completed') {
      return { turn: t, result: res };
    }
  }
  return undefined;
}

/**
 * Host-managed, zero-Git-pollution knowledge plane per owning root session:
 * - Persists named session briefs (`<stateDir>/session-context/<sessionHash>/briefs/<name>`)
 * - Projects completed session runs (`<stateDir>/session-context/<sessionHash>/runs/<runId>-t<turn>.md`)
 * - Exposes a compact progressive-disclosure directory + read-only mount root for delegated turns.
 */
export class SessionContextStore {
  private readonly rootDir: string | undefined;
  private readonly sessions = new Map<string, SessionState>();

  constructor(stateDir?: string) {
    this.rootDir = stateDir ? join(resolve(stateDir), 'session-context') : undefined;
  }

  sessionRootPath(sessionId: string): string | undefined {
    if (!this.rootDir) return undefined;
    const candidate = join(this.rootDir, sessionHash(sessionId));
    if (!candidate.startsWith(this.rootDir + sep)) {
      throw new PreparationRefused('Invalid session context path.');
    }
    return candidate;
  }

  private getState(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { loaded: false, briefs: new Map(), projectedStamps: new Map() };
      this.sessions.set(sessionId, state);
    }
    if (!state.loaded) {
      state.loaded = true;
      this.hydrateFromDisk(sessionId, state);
    }
    return state;
  }

  private hydrateFromDisk(sessionId: string, state: SessionState): void {
    const base = this.sessionRootPath(sessionId);
    if (!base) return;
    const indexPath = join(base, 'index.json');
    const briefsDir = join(base, 'briefs');
    if (!existsSync(briefsDir)) return;

    const metaByName = new Map<string, SessionBriefMeta>();
    if (existsSync(indexPath)) {
      try {
        const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<PersistedBriefIndex>;
        if (parsed?.version === INDEX_VERSION && Array.isArray(parsed.briefs)) {
          for (const item of parsed.briefs) {
            if (!item || typeof item.name !== 'string') continue;
            try {
              const validName = validateBriefName(item.name);
              metaByName.set(validName, {
                name: validName,
                title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, MAX_BRIEF_TITLE_CHARS) : validName,
                version: typeof item.version === 'number' && Number.isSafeInteger(item.version) && item.version >= 1 ? item.version : 1,
                bytes: typeof item.bytes === 'number' && item.bytes >= 0 ? item.bytes : 0,
                updatedAt: typeof item.updatedAt === 'number' && item.updatedAt > 0 ? item.updatedAt : Date.now(),
                source: item.source === 'plan-mode' ? 'plan-mode' : 'brief',
              });
            } catch { /* skip invalid name */ }
          }
        }
      } catch { /* fall back to directory scan */ }
    }

    try {
      for (const entry of readdirSync(briefsDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        let validName: string;
        try { validName = validateBriefName(entry.name); } catch { continue; }
        const filePath = join(briefsDir, validName);
        try {
          const st = lstatSync(filePath);
          if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SESSION_BRIEF_BYTES * 2) continue;
          const content = readFileSync(filePath, 'utf8');
          const bytes = Buffer.byteLength(content, 'utf8');
          if (bytes > MAX_SESSION_BRIEF_BYTES) continue;
          const saved = metaByName.get(validName);
          state.briefs.set(validName, {
            name: validName,
            title: saved?.title ?? extractFirstHeadingOrSummary(content),
            version: saved?.version ?? 1,
            bytes,
            updatedAt: saved?.updatedAt ?? Math.floor(st.mtimeMs),
            source: saved?.source ?? 'brief',
            content,
          });
        } catch { /* skip unreadable brief */ }
      }
    } catch { /* ignore unreadable directory */ }
  }

  private persistBriefIndex(sessionId: string, state: SessionState): void {
    const base = this.sessionRootPath(sessionId);
    if (!base) return;
    ensurePrivateDir(base);
    const briefs: SessionBriefMeta[] = [...state.briefs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ content: _content, ...meta }) => meta);
    const payload: PersistedBriefIndex = { version: INDEX_VERSION, briefs };
    atomicWritePrivate(join(base, 'index.json'), `${JSON.stringify(payload, null, 2)}\n`);
  }

  writeBrief(
    sessionId: string,
    rawName: string,
    rawContent: string,
    options?: { title?: string; source?: 'brief' | 'plan-mode'; truncateOnOversize?: boolean },
  ): SessionBriefRecord {
    const name = validateBriefName(rawName);
    if (typeof rawContent !== 'string' || !rawContent.trim()) {
      throw new PreparationRefused('Brief content must be a non-empty string.');
    }
    let content = redactDelegatedText(rawContent).trim();
    let bytes = Buffer.byteLength(content, 'utf8');
    if (bytes === 0) throw new PreparationRefused('Brief content must be non-empty.');
    if (bytes > MAX_SESSION_BRIEF_BYTES) {
      if (options?.truncateOnOversize) {
        const suffix = '\n… [truncated to 28 KiB session brief limit]';
        const budget = MAX_SESSION_BRIEF_BYTES - Buffer.byteLength(suffix, 'utf8');
        let lo = 0;
        let hi = content.length;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (Buffer.byteLength(content.slice(0, mid), 'utf8') <= budget) lo = mid;
          else hi = mid - 1;
        }
        if (lo > 0 && lo < content.length && /[\uD800-\uDBFF]/.test(content[lo - 1]!) && /[\uDC00-\uDFFF]/.test(content[lo]!)) {
          lo--;
        }
        content = `${content.slice(0, lo).trimEnd()}${suffix}`;
        bytes = Buffer.byteLength(content, 'utf8');
      } else {
        throw new PreparationRefused(
          `Brief "${name}" exceeds the ${Math.floor(MAX_SESSION_BRIEF_BYTES / 1024)} KiB limit (${bytes} bytes). Split into smaller focused briefs.`,
        );
      }
    }

    const state = this.getState(sessionId);
    const prev = state.briefs.get(name);
    if (!prev && state.briefs.size >= MAX_SESSION_BRIEFS) {
      throw new PreparationRefused(
        `Session brief limit reached (${MAX_SESSION_BRIEFS}). Delete an obsolete brief before creating a new one.`,
      );
    }

    const rawTitle = typeof options?.title === 'string' && options.title.trim()
      ? redactDelegatedText(options.title).replace(/\s+/g, ' ').trim().slice(0, MAX_BRIEF_TITLE_CHARS)
      : extractFirstHeadingOrSummary(content);

    const record: SessionBriefRecord = {
      name,
      title: rawTitle || name,
      version: (prev?.version ?? 0) + 1,
      bytes,
      updatedAt: Date.now(),
      source: options?.source ?? 'brief',
      content,
    };

    const base = this.sessionRootPath(sessionId);
    if (base) {
      const briefsDir = ensurePrivateDir(join(base, 'briefs'));
      atomicWritePrivate(join(briefsDir, name), `${content}\n`);
    }
    state.briefs.set(name, record);
    this.persistBriefIndex(sessionId, state);
    return record;
  }

  readBrief(sessionId: string, rawName: string): SessionBriefRecord | undefined {
    const name = validateBriefName(rawName);
    return this.getState(sessionId).briefs.get(name);
  }

  listBriefs(sessionId: string): SessionBriefMeta[] {
    const state = this.getState(sessionId);
    return [...state.briefs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ content: _content, ...meta }) => meta);
  }

  deleteBrief(sessionId: string, rawName: string): boolean {
    const name = validateBriefName(rawName);
    const state = this.getState(sessionId);
    const existed = state.briefs.delete(name);
    const base = this.sessionRootPath(sessionId);
    if (base) {
      const filePath = join(base, 'briefs', name);
      try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
      if (existed) this.persistBriefIndex(sessionId, state);
    }
    return existed;
  }

  briefFilePath(sessionId: string, rawName: string): string | undefined {
    const base = this.sessionRootPath(sessionId);
    if (!base) return undefined;
    const name = validateBriefName(rawName);
    const filePath = join(base, 'briefs', name);
    try {
      const st = lstatSync(filePath);
      if (st.isFile() && !st.isSymbolicLink()) return realpathSync.native(filePath);
    } catch { /* ignore */ }
    return undefined;
  }

  /** Persist or refresh the owning main session's redacted conversation overview file and return its canonical path. */
  ensureSessionOverview(sessionId: string, markdown: string): { path?: string; bytes: number } {
    const bytes = Buffer.byteLength(markdown, 'utf8');
    const base = this.sessionRootPath(sessionId);
    if (!base) return { bytes };

    const state = this.getState(sessionId);
    const dir = ensurePrivateDir(base);
    const filePath = join(dir, SESSION_OVERVIEW_FILENAME);
    const stamp = sha256(markdown);
    if (state.overviewStamp !== stamp || !existsSync(filePath)) {
      atomicWritePrivate(filePath, markdown);
      state.overviewStamp = stamp;
    }
    return { path: realpathSync.native(filePath), bytes };
  }

  /** Ensure a specific completed run turn is projected to disk and return its canonical path (if stateDir exists). */
  ensureRunProjection(
    sessionId: string,
    run: LocalAgentRunSnapshot,
    turn: number,
    result: LocalAgentTurnResult,
  ): { path?: string; bytes: number } {
    const resolved: ResolvedRunContext = {
      runId: run.runId,
      turn,
      category: run.category,
      description: run.description,
      response: result.response ?? '',
      ...(result.taskReport ? { taskReport: result.taskReport } : {}),
      ...(result.evidence?.changedFiles?.length
        ? { changedFiles: result.evidence.changedFiles }
        : run.evidence?.changedFiles?.length
          ? { changedFiles: run.evidence.changedFiles }
          : {}),
      ...(run.worktree?.branch ? { worktreeBranch: run.worktree.branch } : {}),
      ...(run.worktree?.status === 'active' ? { worktreeIsolated: true } : {}),
    };
    const markdown = formatPriorRunProjectionMarkdown(resolved);
    const bytes = Buffer.byteLength(markdown, 'utf8');
    const base = this.sessionRootPath(sessionId);
    if (!base) return { bytes };

    const state = this.getState(sessionId);
    const filename = `${run.runId}-t${turn}.md`;
    const stamp = sha256(markdown);
    const runsDir = ensurePrivateDir(join(base, 'runs'));
    const filePath = join(runsDir, filename);
    if (state.projectedStamps.get(filename) !== stamp || !existsSync(filePath)) {
      atomicWritePrivate(filePath, markdown);
      state.projectedStamps.set(filename, stamp);
    }
    return { path: realpathSync.native(filePath), bytes };
  }

  /** Project recent completed runs for this session and build the progressive-disclosure directory. */
  buildDirectory(
    sessionId: string,
    tracker: SessionRunSource,
    options?: { mountable?: boolean; excludeRunId?: string },
  ): {
    briefs: DirectoryBriefEntry[];
    runs: DirectoryRunEntry[];
    mountedRoot?: string;
  } | undefined {
    const mountable = options?.mountable === true && Boolean(this.rootDir);
    const state = this.getState(sessionId);
    const allBriefs = this.listBriefs(sessionId);

    const sessionRuns = tracker
      .list(sessionId)
      .filter(run => run.runId !== options?.excludeRunId)
      .sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt));

    const completedPairs: Array<{ run: LocalAgentRunSnapshot; turn: number; result: LocalAgentTurnResult }> = [];
    for (const run of sessionRuns) {
      if (completedPairs.length >= MAX_PROJECTED_RUNS_PER_SESSION) break;
      const latest = latestCompletedTurnForRun(run, tracker);
      if (latest) completedPairs.push({ run, ...latest });
    }

    const keepFilenames = new Set<string>();
    const dirRuns: DirectoryRunEntry[] = [];
    let hasFilesOnDisk = false;

    for (const item of completedPairs) {
      const projected = mountable
        ? this.ensureRunProjection(sessionId, item.run, item.turn, item.result)
        : { bytes: 0 };
      if (projected.path) {
        keepFilenames.add(`${item.run.runId}-t${item.turn}.md`);
        hasFilesOnDisk = true;
      }
      if (dirRuns.length < MAX_DIRECTORY_RUNS) {
        const titleSource = item.result.taskReport?.summary?.trim() || item.run.description;
        dirRuns.push({
          runId: item.run.runId,
          turn: item.turn,
          category: item.run.category,
          title: extractFirstHeadingOrSummary(titleSource, 100),
          bytes: projected.bytes,
          ...(item.run.worktree?.branch ? { worktreeBranch: item.run.worktree.branch } : {}),
          ...(item.run.worktree?.status === 'active' ? { unmerged: true } : {}),
          ...(mountable && projected.path ? { mountedPath: projected.path } : {}),
        });
      }
    }

    // Best-effort prune of run projections whose runs were evicted or deleted from tracker.
    const base = this.sessionRootPath(sessionId);
    if (base) {
      const runsDir = join(base, 'runs');
      if (existsSync(runsDir)) {
        try {
          for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.endsWith('.md') && !keepFilenames.has(entry.name)) {
              try { rmSync(join(runsDir, entry.name), { force: true }); } catch { /* ignore */ }
              state.projectedStamps.delete(entry.name);
            }
          }
        } catch { /* ignore */ }
      }
    }

    const dirBriefs: DirectoryBriefEntry[] = allBriefs.slice(0, MAX_DIRECTORY_BRIEFS).map(meta => {
      const mountedPath = this.briefFilePath(sessionId, meta.name);
      if (mountedPath) hasFilesOnDisk = true;
      return {
        name: meta.name,
        title: meta.title,
        version: meta.version,
        bytes: meta.bytes,
        ...(mountable && mountedPath ? { mountedPath } : {}),
      };
    });

    if (dirBriefs.length === 0 && dirRuns.length === 0) return undefined;

    let mountedRoot: string | undefined;
    if (mountable && hasFilesOnDisk && base && existsSync(base)) {
      try { mountedRoot = realpathSync.native(base); } catch { /* ignore */ }
    }

    return {
      briefs: dirBriefs,
      runs: dirRuns,
      ...(mountedRoot ? { mountedRoot } : {}),
    };
  }
}
