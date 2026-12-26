import { createHash, randomUUID } from 'node:crypto';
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
import { isLocalAgentRunInWorkingSet, type LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import { sha256 } from '../../core/sha256.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';

const MAX_PROJECTED_RUNS_PER_SESSION = 24;
const INDEX_VERSION = 2;

interface BriefEntry extends SessionBriefMeta {
  readonly instanceId: string;
  readonly digest: string;
}

type BriefIndex = Map<string, BriefEntry>;

function fileDigest(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function invalidBrief(): never {
  throw new PreparationRefused('Session brief or index is missing, corrupt or unsafe.');
}

function checkDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) invalidBrief();
  return !!stat;
}

function readPrivateFile(path: string, limit: number) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit) invalidBrief();
  return { stat, data: readFileSync(path) };
}

export interface SessionRunSource {
  listWorkingSet(sessionId: string): LocalAgentRunSnapshot[];
  turnResult(runId: string, turn: number): LocalAgentTurnResult | undefined;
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
  const tmpPath = `${targetPath}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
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

type StoredBrief = SessionBriefRecord & { readonly instanceId: string; readonly incomplete?: true };

function markIncompletePlan(record: StoredBrief): StoredBrief {
  if ((record.source === 'plan-mode' || record.name === APPROVED_PLAN_BRIEF_NAME) &&
      (record.content === INCOMPLETE_PLAN || record.content.endsWith('[truncated to 28 KiB session brief limit]'))) {
    return { ...record, title: INCOMPLETE_PLAN, incomplete: true };
  }
  return record;
}

/** Only the fields rendered as completed-turn evidence may cross into another run. */
export function materialText(value: string): string {
  if (typeof value !== 'string') throw new PreparationRefused('Invalid delegated material text.');
  const clean = redactDelegatedText(value);
  if (!clean.includes('/session-context/')) return clean;
  return clean.replace(/(?<![^\s`"'<>=(])\/(?:[^\s`"'<>]*\/)?session-context\/[^\s`"'<>]+/g, '[session context]');
}

export function runFacts(run: ResolvedRunContext): ResolvedRunContext {
  const { runId, turn, taskReport: report, changedFiles, changedFilesTruncated } = run;
  if (typeof runId !== 'string' || !/^lar-[a-f0-9]{12}$/.test(runId) || !Number.isSafeInteger(turn) || turn < 1 ||
      (changedFilesTruncated !== undefined && typeof changedFilesTruncated !== 'boolean') ||
      (report && (report.runId !== runId || report.turn !== turn ||
        !['completed', 'partial', 'blocked'].includes(report.outcome)))) {
    throw new PreparationRefused('Invalid upstream run or task report identity.');
  }
  const tests = report?.tests;
  if (tests && ![tests.passed, tests.failed, tests.skipped].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new PreparationRefused('Invalid upstream test counts.');
  }
  function lines(values: readonly string[]) {
    if (!Array.isArray(values)) throw new PreparationRefused('Invalid upstream evidence.');
    return values.map(materialText);
  }
  return {
    runId, turn, category: materialText(run.category), description: materialText(run.description),
    response: materialText(run.response),
    ...(report && { taskReport: {
      runId, turn, outcome: report.outcome, summary: materialText(report.summary),
      evidence: lines(report.evidence), changedFiles: lines(report.changedFiles), gaps: lines(report.gaps),
      ...(tests && { tests: { passed: tests.passed, failed: tests.failed, skipped: tests.skipped } }),
    } }),
    ...(changedFiles && { changedFiles: lines(changedFiles) }),
    ...(changedFilesTruncated !== undefined && { changedFilesTruncated }),
  };
}

/** Immutable evidence comes from the requested completed turn, including an explicit empty file list. */
export function completedRunContext(run: LocalAgentRunSnapshot, result: LocalAgentTurnResult) {
  if (run.runId !== result.runId || result.status !== 'completed') {
    throw new PreparationRefused('Expected a matching completed run result.');
  }
  const { changedFiles, changedFilesTruncated } = result.evidence ?? {};
  return runFacts({
    runId: run.runId, turn: result.turn, category: run.category, description: run.description,
    response: result.response ?? '',
    ...(result.taskReport && { taskReport: result.taskReport }),
    ...(changedFiles && { changedFiles }),
    ...(changedFilesTruncated !== undefined && { changedFilesTruncated }),
  });
}

export interface TurnContextView {
  readonly root: string;
  readonly files: readonly string[];
  release(): void;
}

// One exit hook for outstanding grants, including standalone callers. Never
// sweep the shared container: another host can own a live view there.
const activeViews = new Set<string>();

function releaseView(root: string): void {
  if (!activeViews.has(root)) return;
  rmSync(root, { recursive: true, force: true, maxRetries: 2 });
  activeViews.delete(root);
  if (!activeViews.size) process.off('exit', releaseOutstandingViews);
}

function releaseOutstandingViews(): void {
  for (const root of activeViews) {
    try { releaseView(root); } catch { /* best effort at process exit */ }
  }
}

/** Persistent session records are private. Only a disposable per-turn copy can be granted. */
export class SessionContextStore {
  private readonly rootDir: string | undefined;
  private readonly memory = new Map<string, Map<string, StoredBrief>>();
  private readonly blockedPlans = new Set<string>();
  private readonly projectedStamps = new Map<string, Map<string, string>>();

  forgetSession(id: string): void {
    this.memory.delete(id);
    this.projectedStamps.delete(id);
    for (const key of this.blockedPlans) if (JSON.parse(key)[0] === id) this.blockedPlans.delete(key);
  }

  private readonly namespace: (id: string) => string;
  constructor(stateDir?: string, namespace: (id: string) => string = id => id) {
    this.namespace = namespace;
    this.rootDir = stateDir ? join(resolve(stateDir), 'session-context') : undefined;
  }

  sessionRootPath(sessionId: string): string | undefined {
    if (!this.rootDir) return undefined;
    const candidate = join(this.rootDir, sessionHash(this.namespace(sessionId)));
    if (!candidate.startsWith(this.rootDir + sep)) {
      throw new PreparationRefused('Invalid session context path.');
    }
    return candidate;
  }

  /** Also protect the actual store when the caller has no host policy (standalone entry). */
  overlapsContext(path: string): boolean {
    if (!this.rootDir) return false;
    const root = existsSync(this.rootDir) ? realpathSync.native(this.rootDir) : this.rootDir;
    return path === root || path.startsWith(root + sep) || root.startsWith(path + sep);
  }

  // Reload the small manifest on every authorization. Never rebuild a v2 allowlist
  // from files left behind by a failed delete, even if the manifest goes missing.
  private index(base: string): BriefIndex {
    const entries: BriefIndex = new Map();
    if (!checkDirectory(this.rootDir!) || !checkDirectory(base)) return entries;
    const marker = join(base, '.indexed');
    const indexed = lstatSync(marker, { throwIfNoEntry: false });
    if (indexed && !indexed.isFile()) invalidBrief();
    const raw = readPrivateFile(join(base, 'index.json'), 256 * 1024)?.data;
    let saved: { version: number; briefs: BriefEntry[]; digest?: string } | undefined;
    if (raw) {
      try { saved = JSON.parse(raw.toString()); } catch { invalidBrief(); }
      if (!saved || !Array.isArray(saved.briefs) || ![1, INDEX_VERSION].includes(saved.version)) invalidBrief();
    }
    if (saved?.version === INDEX_VERSION) {
      if (saved.digest !== fileDigest(JSON.stringify([basename(base), saved.briefs]))) invalidBrief();
      for (const item of saved.briefs) {
        if (!item || validateBriefName(item.name) !== item.name || entries.has(item.name) ||
            !item.instanceId || !item.digest || !Number.isSafeInteger(item.version) || item.version < 1) invalidBrief();
        entries.set(item.name, item);
      }
    } else {
      if (indexed) invalidBrief();
      this.loadLegacyBriefs(join(base, 'briefs'), entries, saved?.briefs);
    }
    return entries;
  }

  private loadLegacyBriefs(dir: string, entries: BriefIndex, saved?: SessionBriefMeta[]): void {
    if (!checkDirectory(dir)) return;
    // A v1 manifest can already exclude a name whose unlink failed. Only
    // directory-only stores need discovery until the first mutation.
    const names = saved?.map(item => item?.name) ??
      readdirSync(dir, { withFileTypes: true }).filter(file => file.isFile()).map(file => file.name);
    for (const name of names) {
      if (saved) {
        if (validateBriefName(name) !== name || entries.has(name)) invalidBrief();
      } else {
        try { if (validateBriefName(name) !== name) continue; } catch { continue; }
      }
      const path = join(dir, name);
      const file = readPrivateFile(path, MAX_SESSION_BRIEF_BYTES + 1);
      if (!file) continue;
      const { stat, data } = file;
      const content = data.toString().replace(/\n$/, '');
      const bytes = Buffer.byteLength(content);
      const old = saved?.find(item => item?.name === name);
      const version = old?.version ?? 1;
      // Some v1 writers counted the extra newline on disk.
      if (!content.trim() || bytes > MAX_SESSION_BRIEF_BYTES || !Number.isSafeInteger(version) || version < 1 ||
          (old?.bytes !== undefined && old.bytes !== bytes && old.bytes !== data.length)) invalidBrief();
      // Stable across read-only binds and restarts, including before migration.
      // Birth time distinguishes reused inodes. Fall back to ctime if unavailable.
      const instanceId = fileDigest(`legacy:${stat.dev}:${stat.ino}:${stat.birthtimeNs || stat.ctimeNs}`);
      entries.set(name, {
        name, bytes, instanceId, digest: fileDigest(data),
        title: typeof old?.title === 'string' ? redactDelegatedText(old.title).slice(0, MAX_BRIEF_TITLE_CHARS)
          : extractFirstHeadingOrSummary(content),
        version,
        updatedAt: old?.updatedAt ?? Number(stat.mtimeMs),
        source: old?.source === 'plan-mode' ? 'plan-mode' : 'brief',
      });
    }
  }

  // Publish the existing allowlist before a first mutation can leave residual files.
  private prepareBriefMutation(base: string, entries: BriefIndex): void {
    const marker = join(base, '.indexed');
    if (existsSync(marker)) return;
    this.persistBriefIndex(base, entries);
    atomicWritePrivate(marker, '2\n');
  }

  private persistBriefIndex(base: string, entries: BriefIndex): void {
    const briefs = [...entries.values()];
    const digest = fileDigest(JSON.stringify([basename(base), briefs]));
    atomicWritePrivate(join(base, 'index.json'), JSON.stringify({ version: INDEX_VERSION, briefs, digest }) + '\n');
  }

  private briefData(base: string, entry: BriefEntry): Buffer | undefined {
    const dir = join(base, 'briefs');
    if (!checkDirectory(dir)) return;
    const data = readPrivateFile(join(dir, entry.name), MAX_SESSION_BRIEF_BYTES + 1)?.data;
    if (data && fileDigest(data) !== entry.digest) invalidBrief();
    return data;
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

    const planKey = JSON.stringify([this.namespace(sessionId), name]);
    // An unsuccessful oversized approval must not silently leave the old approval live.
    if (content === INCOMPLETE_PLAN) this.blockedPlans.add(planKey);
    const base = this.sessionRootPath(sessionId);
    if (base) {
      ensurePrivateDir(this.rootDir!);
      ensurePrivateDir(base);
    }
    const entries = base ? this.index(base) : undefined;
    const memory = this.memory.get(this.namespace(sessionId));
    const previous = entries?.get(name);
    const oldData = base && previous ? this.briefData(base, previous) : undefined;
    const prev = oldData ? previous : memory?.get(name);
    const records = entries ?? memory;
    if (records && !records.has(name) && records.size >= MAX_SESSION_BRIEFS) {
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
      instanceId: prev?.instanceId ?? randomUUID(),
      version: (prev?.version ?? 0) + 1,
      bytes,
      updatedAt: Date.now(),
      source: options?.source ?? 'brief',
      content,
    });

    if (base && entries) {
      this.prepareBriefMutation(base, entries);
      const path = join(ensurePrivateDir(join(base, 'briefs')), name);
      const data = content + '\n';
      const { content: _content, ...meta } = record;
      entries.set(name, { ...meta, digest: fileDigest(data) });
      atomicWritePrivate(path, data);
      try {
        this.persistBriefIndex(base, entries);
      } catch (error) {
        // The manifest is still authoritative. Roll back the compatibility file.
        if (oldData) atomicWritePrivate(path, oldData.toString());
        else rmSync(path, { force: true });
        throw error;
      }
    } else {
      const briefs = memory ?? new Map<string, StoredBrief>();
      briefs.set(name, record);
      this.memory.set(this.namespace(sessionId), briefs);
    }
    this.blockedPlans.delete(planKey);
    return { ...record };
  }

  readBrief(sessionId: string, rawName: string): StoredBrief | undefined {
    const name = validateBriefName(rawName);
    const base = this.sessionRootPath(sessionId);
    if (this.blockedPlans.has(JSON.stringify([this.namespace(sessionId), name]))) invalidBrief();
    if (!base) {
      const record = this.memory.get(this.namespace(sessionId))?.get(name);
      return record && { ...record };
    }
    const entry = this.index(base).get(name);
    if (!entry) return;
    const data = this.briefData(base, entry);
    if (!data) return;
    const { digest: _digest, ...meta } = entry;
    return markIncompletePlan({ ...meta, content: redactDelegatedText(data.toString().replace(/\n$/, '')) });
  }

  listBriefs(sessionId: string): SessionBriefMeta[] {
    const base = this.sessionRootPath(sessionId);
    const records = base ? [...this.index(base).values()] : [...(this.memory.get(this.namespace(sessionId))?.values() ?? [])];
    return records.sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ name, title, bytes, version, updatedAt, source }) => ({ name, title, bytes, version, updatedAt, source }));
  }

  deleteBrief(sessionId: string, rawName: string): boolean {
    const name = validateBriefName(rawName);
    const base = this.sessionRootPath(sessionId);
    if (!base) return this.memory.get(this.namespace(sessionId))?.delete(name) ?? false;
    const entries = this.index(base);
    if (!entries.has(name)) return false;
    this.prepareBriefMutation(base, entries);
    entries.delete(name);
    this.persistBriefIndex(base, entries);
    this.blockedPlans.delete(JSON.stringify([this.namespace(sessionId), name]));
    const dir = join(base, 'briefs');
    try {
      if (checkDirectory(dir)) rmSync(join(dir, name), { force: true });
    } catch (cause) {
      throw new PreparationRefused('Brief revoked, but physical deletion failed.', { cause });
    }
    return true;
  }

  briefFilePath(sessionId: string, rawName: string): string | undefined {
    const base = this.sessionRootPath(sessionId);
    if (!base) return;
    const record = this.readBrief(sessionId, rawName);
    if (record) return realpathSync.native(join(base, 'briefs', record.name));
  }

  createTurnView(files: ReadonlyMap<string, string>): TurnContextView | undefined {
    if (!this.rootDir || files.size === 0) return;
    const root = mkdtempSync(join(ensurePrivateDir(this.rootDir), 'turn-'));
    if (!activeViews.size) process.once('exit', releaseOutstandingViews);
    activeViews.add(root);
    const release = () => releaseView(root);
    try {
      for (const [name, content] of files) {
        const path = resolve(root, name);
        if (!path.startsWith(root + sep) || name !== path.slice(root.length + 1) || name.includes('\\')) {
          throw new PreparationRefused('Invalid context projection path.');
        }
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
    if (run.sessionId !== sessionId || result.turn !== turn) {
      throw new PreparationRefused('Run projection does not match this session and turn.');
    }
    const markdown = formatPriorRunProjectionMarkdown(completedRunContext(run, result));
    const bytes = Buffer.byteLength(markdown, 'utf8');
    const base = this.sessionRootPath(sessionId);
    if (!base) return { bytes };

    ensurePrivateDir(this.rootDir!);
    const stamps = this.projectedStamps.get(this.namespace(sessionId)) ?? new Map<string, string>();
    this.projectedStamps.set(this.namespace(sessionId), stamps);
    const filename = `${run.runId}-t${turn}.md`;
    const stamp = sha256(markdown);
    const runsDir = ensurePrivateDir(join(ensurePrivateDir(base), 'runs'));
    const filePath = join(runsDir, filename);
    if (stamps.get(filename) !== stamp || !existsSync(filePath)) {
      atomicWritePrivate(filePath, markdown);
      stamps.set(filename, stamp);
      // Keep the private convenience cache bounded only on writes, never on list or preflight.
      const cached = readdirSync(runsDir).filter(name => /^lar-[a-f0-9]{12}-t\d+\.md$/.test(name));
      if (cached.length > MAX_PROJECTED_RUNS_PER_SESSION) {
        const oldest = cached.map(name => ({ name, time: lstatSync(join(runsDir, name)).mtimeMs }))
          .sort((a, b) => a.time - b.time);
        for (const { name } of oldest.filter(item => item.name !== filename).slice(0, cached.length - MAX_PROJECTED_RUNS_PER_SESSION)) {
          rmSync(join(runsDir, name), { force: true });
          stamps.delete(name);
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
    const candidates = (options?.sessionRuns ?? tracker.listWorkingSet(sessionId))
      .filter(run => run.sessionId === sessionId && isLocalAgentRunInWorkingSet(run) &&
        run.runId !== options?.excludeRunId && !options?.attached?.has(run.runId))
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
