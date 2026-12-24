import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { isProtectedExternalReadPath, resolveRealPath } from './path-policy.ts';
import { isSensitivePathSegment } from './paths.ts';

const MANIFEST_FILENAME = '.octopus-inherited-manifest.json';
const DEFAULT_MAX_FILES = 256;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 8;

const SECRET_FILENAME_RE =
  /^(?:auth\.json|opencode\.db(?:-wal|-shm)?|.*\.(?:sqlite|sqlite-wal|sqlite-shm|pem|key|p12|pfx)|.*(?:oauth|cred|credential|token|account|secret|auth|key).*\.json)$/i;

interface SyncManifest {
  version: 1;
  fingerprint: string;
  files: string[];
}

type PlannedEntry =
  | { kind: 'inline'; content: string; mode: number; hash: string }
  | { kind: 'copy'; realSrc: string; size: number; mtimeMs: number; mode: number };

export interface HostConfigProjectionOptions {
  readonly targetRoot: string;
  readonly inheritHostConfig: boolean;
  readonly hostExists: boolean;
  readonly stateDir?: string | undefined;
  /** Legacy marker filename from earlier versions (triggers one-time cleanup when disabling). */
  readonly legacyMarker?: string | undefined;
  /** Legacy top-level entries that may exist when only `legacyMarker` is present. */
  readonly legacyEntries?: readonly string[] | undefined;
  /** Synthesized sanitized files (e.g. `config.toml`, `opencode.json`, `settings.json`). */
  readonly extraFiles?: ReadonlyArray<{
    readonly relPath: string;
    readonly content: string;
    readonly mode?: number | undefined;
    /** Optional guard: return false to avoid overwriting a user-authored target file. */
    readonly canOverwrite?: ((targetPath: string) => boolean) | undefined;
  }> | undefined;
  /** Direct host files to copy (e.g. `AGENTS.md`, `GEMINI.md`). */
  readonly copyFiles?: ReadonlyArray<{ readonly src: string; readonly relPath: string }> | undefined;
  /** Host subdirectories to project recursively (e.g. `skills`, `rules`, `prompts`). */
  readonly copyDirs?: ReadonlyArray<{ readonly src: string; readonly relPath: string }> | undefined;
  /** Optional guard called before removing a previously owned path (e.g. when migrating ownership away). */
  readonly canRemove?: ((relPath: string, destPath: string) => boolean) | undefined;
  readonly maxFiles?: number | undefined;
  readonly maxBytes?: number | undefined;
}

export function isHostConfigSecretName(name: string): boolean {
  if (!name || name === '.git' || name === 'node_modules') return true;
  if (name.startsWith('.')) return true;
  if (isSensitivePathSegment(name)) return true;
  return SECRET_FILENAME_RE.test(name);
}

/** Atomically writes a file via a same-directory temp file + rename so concurrent readers never observe torn files. */
export function atomicWriteFileSync(destPath: string, data: string | Buffer, mode = 0o600): void {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.octopus-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmpPath, data, { mode, flag: 'wx' });
    renameSync(tmpPath, destPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function readManifest(manifestPath: string): SyncManifest | undefined {
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<SyncManifest>;
    if (raw && raw.version === 1 && typeof raw.fingerprint === 'string' && Array.isArray(raw.files)) {
      return {
        version: 1,
        fingerprint: raw.fingerprint,
        files: raw.files.filter((f): f is string => typeof f === 'string' && !f.includes('..') && !f.startsWith('/')),
      };
    }
  } catch { /* missing or corrupt manifest */ }
  return undefined;
}

function removeEmptyParents(filePath: string, stopRoot: string): void {
  let dir = dirname(filePath);
  while (dir !== stopRoot && dir.startsWith(stopRoot + sep)) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

/**
 * Resolves an entry for bounded host-config projection.
 * Allows safe dereferencing of symlinks (e.g. `~/.codex/skills/x -> ~/.agents/skills/x` or dotfiles managers)
 * as long as the real target is not a protected credential store and does not form a cycle.
 */
function resolveSafeSource(
  entryPath: string,
  visitedDirs: Set<string>,
  stateDir?: string,
): { realPath: string; isFile: boolean; isDirectory: boolean; size: number; mtimeMs: number } | undefined {
  const lst = lstatSync(entryPath, { throwIfNoEntry: false });
  if (!lst) return undefined;
  if (!lst.isSymbolicLink()) {
    const real = resolveRealPath(entryPath);
    if (!real) return undefined;
    if (lst.isDirectory() && visitedDirs.has(real)) return undefined;
    return {
      realPath: real,
      isFile: lst.isFile(),
      isDirectory: lst.isDirectory(),
      size: lst.size,
      mtimeMs: lst.mtimeMs,
    };
  }
  const real = resolveRealPath(entryPath);
  if (!real || visitedDirs.has(real) || isProtectedExternalReadPath(real, stateDir)) return undefined;
  try {
    const st = statSync(real);
    if (!st.isFile() && !st.isDirectory()) return undefined;
    return {
      realPath: real,
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return undefined;
  }
}

function collectDirectory(
  srcDir: string,
  relPrefix: string,
  planned: Map<string, PlannedEntry>,
  budget: { files: number; bytes: number },
  visitedDirs: Set<string>,
  stateDir?: string,
  depth = 0,
): void {
  if (depth > MAX_DEPTH || budget.files <= 0 || budget.bytes <= 0) return;
  const resolved = resolveSafeSource(srcDir, visitedDirs, stateDir);
  if (!resolved || !resolved.isDirectory) return;
  visitedDirs.add(resolved.realPath);
  try {
    let entries;
    try {
      entries = readdirSync(resolved.realPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (budget.files <= 0 || budget.bytes <= 0) break;
      if (isHostConfigSecretName(entry.name)) continue;
      const fullPath = join(resolved.realPath, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const item = resolveSafeSource(fullPath, visitedDirs, stateDir);
      if (!item) continue;
      if (item.isFile) {
        if (item.size > budget.bytes) continue;
        budget.files--;
        budget.bytes -= item.size;
        planned.set(relPath, {
          kind: 'copy',
          realSrc: item.realPath,
          size: item.size,
          mtimeMs: item.mtimeMs,
          mode: 0o600,
        });
      } else if (item.isDirectory) {
        collectDirectory(item.realPath, relPath, planned, budget, visitedDirs, stateDir, depth + 1);
      }
    }
  } finally {
    visitedDirs.delete(resolved.realPath);
  }
}

function computeFingerprint(planned: Map<string, PlannedEntry>): string {
  const hash = createHash('sha256');
  const keys = [...planned.keys()].sort();
  for (const key of keys) {
    const entry = planned.get(key)!;
    if (entry.kind === 'inline') {
      hash.update(`I:${key}:${entry.hash}\n`);
    } else {
      hash.update(`C:${key}:${entry.realSrc}:${entry.size}:${Math.trunc(entry.mtimeMs)}\n`);
    }
  }
  return hash.digest('hex').slice(0, 32);
}

/**
 * Shared, concurrency-safe host-config projection engine for Codex, OpenCode, and AGY.
 * - Never deletes directories before recopying (writes atomically via temp+rename, then prunes stale owned files).
 * - Tracks exact owned paths in `.octopus-inherited-manifest.json` so disabling inheritance cleans only managed files.
 * - Skips redundant disk writes when source fingerprint is unchanged.
 * - Safely dereferences symlinks (skills CLI / dotfiles) while rejecting protected credential targets.
 * Returns the active projection fingerprint (empty string when disabled or empty).
 */
export function syncHostConfigProjection(options: HostConfigProjectionOptions): string {
  const targetRoot = options.targetRoot;
  const manifestPath = join(targetRoot, MANIFEST_FILENAME);
  const legacyMarkerPath = options.legacyMarker ? join(targetRoot, options.legacyMarker) : undefined;
  const prevManifest = readManifest(manifestPath);
  const hadLegacyMarker = Boolean(legacyMarkerPath && existsSync(legacyMarkerPath));

  const cleanupManaged = () => {
    if (prevManifest) {
      for (const relPath of prevManifest.files) {
        const dest = join(targetRoot, relPath);
        if (options.canRemove && !options.canRemove(relPath, dest)) continue;
        try { rmSync(dest, { force: true }); } catch { /* ignore */ }
        removeEmptyParents(dest, targetRoot);
      }
      try { rmSync(manifestPath, { force: true }); } catch { /* ignore */ }
    } else if (hadLegacyMarker && options.legacyEntries?.length) {
      for (const rel of options.legacyEntries) {
        const dest = join(targetRoot, rel);
        if (options.canRemove && !options.canRemove(rel, dest)) continue;
        try { rmSync(dest, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    if (legacyMarkerPath && existsSync(legacyMarkerPath)) {
      try { rmSync(legacyMarkerPath, { force: true }); } catch { /* ignore */ }
    }
  };

  if (!options.inheritHostConfig || !options.hostExists) {
    cleanupManaged();
    return '';
  }

  mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  const prevOwnedSet = new Set(prevManifest?.files ?? []);
  const planned = new Map<string, PlannedEntry>();
  const budget = {
    files: options.maxFiles ?? DEFAULT_MAX_FILES,
    bytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
  };
  const visitedDirs = new Set<string>();

  for (const extra of options.extraFiles ?? []) {
    const destPath = join(targetRoot, extra.relPath);
    const alreadyOwned = prevOwnedSet.has(extra.relPath) || hadLegacyMarker;
    const allowed = !existsSync(destPath) || alreadyOwned || (extra.canOverwrite?.(destPath) ?? false);
    if (!allowed) continue;
    const hash = createHash('sha256').update(extra.content).digest('hex');
    planned.set(extra.relPath, {
      kind: 'inline',
      content: extra.content,
      mode: extra.mode ?? 0o600,
      hash,
    });
  }

  for (const file of options.copyFiles ?? []) {
    if (budget.files <= 0 || budget.bytes <= 0) break;
    const item = resolveSafeSource(file.src, visitedDirs, options.stateDir);
    if (!item || !item.isFile || item.size > budget.bytes) continue;
    budget.files--;
    budget.bytes -= item.size;
    planned.set(file.relPath, {
      kind: 'copy',
      realSrc: item.realPath,
      size: item.size,
      mtimeMs: item.mtimeMs,
      mode: 0o600,
    });
  }

  for (const dir of options.copyDirs ?? []) {
    if (budget.files <= 0 || budget.bytes <= 0) break;
    collectDirectory(dir.src, dir.relPath, planned, budget, visitedDirs, options.stateDir);
  }

  const fingerprint = computeFingerprint(planned);

  // Fast path: source fingerprint matches manifest and all managed targets are still present.
  if (
    prevManifest &&
    prevManifest.fingerprint === fingerprint &&
    prevManifest.files.every(rel => existsSync(join(targetRoot, rel)))
  ) {
    return fingerprint;
  }

  const written: string[] = [];
  for (const [relPath, entry] of planned) {
    const destPath = join(targetRoot, relPath);
    // Guard against path traversal out of targetRoot.
    const relCheck = relative(targetRoot, destPath);
    if (!relCheck || relCheck.startsWith('..') || relCheck.startsWith(sep)) continue;
    try {
      if (entry.kind === 'inline') {
        atomicWriteFileSync(destPath, entry.content, entry.mode);
      } else {
        const bytes = readFileSync(entry.realSrc);
        atomicWriteFileSync(destPath, bytes, entry.mode);
      }
      written.push(relPath);
    } catch { /* ignore individual unreadable file */ }
  }

  const writtenSet = new Set(written);
  for (const oldRel of prevOwnedSet) {
    if (!writtenSet.has(oldRel)) {
      const stale = join(targetRoot, oldRel);
      if (options.canRemove && !options.canRemove(oldRel, stale)) continue;
      try { rmSync(stale, { force: true }); } catch { /* ignore */ }
      removeEmptyParents(stale, targetRoot);
    }
  }

  if (legacyMarkerPath && existsSync(legacyMarkerPath)) {
    try { rmSync(legacyMarkerPath, { force: true }); } catch { /* ignore */ }
  }

  const manifest: SyncManifest = {
    version: 1,
    fingerprint,
    files: written.sort(),
  };
  try {
    atomicWriteFileSync(manifestPath, JSON.stringify(manifest) + '\n', 0o600);
  } catch { /* best-effort manifest write */ }

  return fingerprint;
}
