import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import {
  APPROVED_PLAN_BRIEF_NAME,
  extractFirstHeadingOrSummary,
  formatPriorRunProjectionMarkdown,
  MAX_BRIEF_TITLE_CHARS,
  MAX_DIRECTORY_BRIEFS,
  MAX_DIRECTORY_RUNS,
  MAX_SESSION_BRIEF_BYTES,
  MAX_SESSION_BRIEFS,
  redactDelegatedText,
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
  turnResult(runId: string, turn: number): LocalAgentTurnResult | undefined;
}

interface SessionState {
  loaded: boolean;
  briefs: Map<string, StoredBrief>;
  projectedStamps: Map<string, string>;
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
    if (res?.status === 'completed' && res.turn === t && res.runId === run.runId) {
      return { turn: t, result: res };
    }
  }
  return undefined;
}

const INCOMPLETE_PLAN = 'Incomplete approved plan exceeds 28 KiB. Split the plan into smaller briefs and attach them explicitly.';

type StoredBrief = SessionBriefRecord & { readonly incomplete?: true };

function markIncompletePlan(record: SessionBriefRecord): StoredBrief {
  if ((record.source === 'plan-mode' || record.name === APPROVED_PLAN_BRIEF_NAME) &&
      (record.content === INCOMPLETE_PLAN || record.content.endsWith('[truncated to 28 KiB session brief limit]'))) {
    return { ...record, title: INCOMPLETE_PLAN, incomplete: true };
  }
  return record;
}

/** Immutable evidence comes from the requested completed turn, including an explicit empty file list. */
export function completedRunContext(run: LocalAgentRunSnapshot, result: LocalAgentTurnResult) {
  if (run.runId !== result.runId || result.status !== 'completed') {
    throw new PreparationRefused('Expected a matching completed run result.');
  }
  const { changedFiles, changedFilesTruncated } = result.evidence ?? {};
  return {
    runId: run.runId,
    turn: result.turn,
    category: run.category,
    description: run.description,
    response: result.response ?? '',
    ...(result.taskReport && { taskReport: structuredClone(result.taskReport) }),
    ...(changedFiles && { changedFiles: [...changedFiles] }),
    ...(changedFilesTruncated !== undefined && { changedFilesTruncated }),
  } satisfies ResolvedRunContext & { changedFilesTruncated?: boolean };
}

export interface TurnContextView {
  readonly root: string;
  readonly files: readonly string[];
  release(): void;
}

/** Persistent session records are private. Only a disposable per-turn copy can be granted. */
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
          const content = readFileSync(filePath, 'utf8').replace(/\n$/, '');
          const bytes = Buffer.byteLength(content, 'utf8');
          if (bytes > MAX_SESSION_BRIEF_BYTES) continue;
          const saved = metaByName.get(validName);
          state.briefs.set(validName, markIncompletePlan({
            name: validName,
            title: saved?.title ?? extractFirstHeadingOrSummary(content),
            version: saved?.version ?? 1,
            bytes,
            updatedAt: saved?.updatedAt ?? Math.floor(st.mtimeMs),
            source: saved?.source ?? 'brief',
            content,
          }));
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
    options?: { title?: string; source?: 'brief' | 'plan-mode' },
  ): StoredBrief {
    const name = validateBriefName(rawName);
    if (typeof rawContent !== 'string' || !rawContent.trim()) {
      throw new PreparationRefused('Brief content must be a non-empty string.');
    }
    let content = redactDelegatedText(rawContent).trim();
    let bytes = Buffer.byteLength(content, 'utf8');
    if (bytes === 0) throw new PreparationRefused('Brief content must be non-empty.');
    if (bytes > MAX_SESSION_BRIEF_BYTES ||
        (options?.source === 'plan-mode' && Buffer.byteLength(rawContent, 'utf8') > MAX_SESSION_BRIEF_BYTES)) {
      if (options?.source === 'plan-mode') {
        // Replace any previous approval with a durable refusal, never a partial specification.
        content = INCOMPLETE_PLAN;
        bytes = Buffer.byteLength(content);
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

    const record = markIncompletePlan({
      name,
      title: rawTitle || name,
      version: (prev?.version ?? 0) + 1,
      bytes,
      updatedAt: Date.now(),
      source: options?.source ?? 'brief',
      content,
    });

    // If storage fails, an older plan must still be inaccessible in the live session.
    if (record.incomplete) state.briefs.set(name, record);
    const base = this.sessionRootPath(sessionId);
    if (base) {
      const briefsDir = ensurePrivateDir(join(ensurePrivateDir(base), 'briefs'));
      atomicWritePrivate(join(briefsDir, name), `${content}\n`);
    }
    state.briefs.set(name, record);
    this.persistBriefIndex(sessionId, state);
    return record;
  }

  readBrief(sessionId: string, rawName: string): StoredBrief | undefined {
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

  createTurnView(files: ReadonlyMap<string, string>): TurnContextView | undefined {
    if (!this.rootDir || files.size === 0) return;
    const root = mkdtempSync(join(ensurePrivateDir(this.rootDir), 'turn-'));
    const release = () => rmSync(root, { recursive: true, force: true, maxRetries: 2 });
    try {
      for (const [name, content] of files) {
        const path = resolve(root, name);
        if (!path.startsWith(root + sep)) throw new PreparationRefused('Invalid context projection path.');
        atomicWritePrivate(path, content);
      }
      return { root, files: [...files.keys()].map(name => join(root, name)), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Ensure a specific completed run turn is projected to disk and return its canonical path (if stateDir exists). */
  ensureRunProjection(
    sessionId: string,
    run: LocalAgentRunSnapshot,
    turn: number,
    result: LocalAgentTurnResult,
  ): { path?: string; bytes: number } {
    if (run.sessionId !== sessionId || result.turn !== turn || basename(run.runId) !== run.runId) {
      throw new PreparationRefused('Run projection does not match this session and turn.');
    }
    const markdown = formatPriorRunProjectionMarkdown(completedRunContext(run, result));
    const bytes = Buffer.byteLength(markdown, 'utf8');
    const base = this.sessionRootPath(sessionId);
    if (!base) return { bytes };

    const state = this.getState(sessionId);
    const filename = `${run.runId}-t${turn}.md`;
    const stamp = sha256(markdown);
    const runsDir = ensurePrivateDir(join(ensurePrivateDir(base), 'runs'));
    const filePath = join(runsDir, filename);
    if (state.projectedStamps.get(filename) !== stamp || !existsSync(filePath)) {
      atomicWritePrivate(filePath, markdown);
      state.projectedStamps.set(filename, stamp);
      // Keep the private convenience cache bounded only on writes, never on list or preflight.
      const cached = readdirSync(runsDir).filter(name => /^lar-[a-f0-9]{12}-t\d+\.md$/.test(name));
      if (cached.length > MAX_PROJECTED_RUNS_PER_SESSION) {
        const oldest = cached.map(name => ({ name, time: lstatSync(join(runsDir, name)).mtimeMs }))
          .sort((a, b) => a.time - b.time);
        for (const { name } of oldest.filter(item => item.name !== filename).slice(0, cached.length - MAX_PROJECTED_RUNS_PER_SESSION)) {
          rmSync(join(runsDir, name), { force: true });
          state.projectedStamps.delete(name);
        }
      }
    }
    return { path: realpathSync.native(filePath), bytes };
  }

  /** Discovery metadata only. Looking up a directory never writes, grants, or prunes files. */
  buildDirectory(
    sessionId: string,
    tracker: SessionRunSource,
    options?: { excludeRunId?: string; attached?: ReadonlySet<string>; sessionRuns?: readonly LocalAgentRunSnapshot[] },
  ): { briefs: DirectoryBriefEntry[]; runs: DirectoryRunEntry[] } | undefined {
    const briefs = this.listBriefs(sessionId).slice(0, MAX_DIRECTORY_BRIEFS)
      .map(({ name, title, version, bytes }) => ({ name, title, version, bytes }));
    const runs: DirectoryRunEntry[] = [];
    const candidates = (options?.sessionRuns ?? tracker.list(sessionId))
      .filter(run => run.sessionId === sessionId && run.runId !== options?.excludeRunId && !options?.attached?.has(run.runId))
      .sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt));
    for (const run of candidates) {
      const latest = latestCompletedTurnForRun(run, tracker);
      if (!latest) continue;
      runs.push({
        runId: run.runId,
        turn: latest.turn,
        category: run.category,
        title: extractFirstHeadingOrSummary(latest.result.taskReport?.summary?.trim() || run.description, 100),
        ...(run.worktree?.branch && { worktreeBranch: run.worktree.branch }),
        ...(run.worktree?.status === 'active' && { unmerged: true }),
      });
      if (runs.length >= MAX_DIRECTORY_RUNS) break;
    }
    return briefs.length || runs.length ? { briefs, runs } : undefined;
  }
}
