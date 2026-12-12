import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, opendirSync,
  readlinkSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { LocalAgentDiffResponse, LocalAgentWorktreeInfo } from '../../core/local-agent-runs.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { isProtectedExternalReadPath } from '../engines/agy/runtime/permission-manager.ts';

const limit = 16 * 1024;
const refused = () => new PreparationRefused('[opencode_denied] Cannot verify this single-file worktree or its original Git source.');
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const fdPath = (fd: number) => '/proc/self/fd/' + fd;
const pin = (path: string) => openSync(path, 0x200000 /* Linux O_PATH */ | constants.O_NOFOLLOW);

export function editPath(input: unknown) {
  if (typeof input !== 'string' || input.length > 160 ||
      !/^(?:README\.md|(?:src|docs)\/(?:[a-zA-Z0-9_-]+\/){0,5}[a-zA-Z0-9_-]+\.(?:ts|tsx|js|jsx|py|rs|go|md))$/.test(input) ||
      /agents\.md|claude\.md|node_modules|credentials?|secrets?|password|passwd|tokens?|auth|private|keys?|certs?|id_rsa|config|settings|(^|[/_-])env([/_.-]|$)/i.test(input))
    throw new PreparationRefused('[opencode_denied] editPaths requires one existing, non-sensitive source or Markdown file.');
  return input;
}

function text(data: Buffer) {
  const value = data.toString('utf8');
  if (!value.trim() || data.length > limit || !Buffer.from(value).equals(data) ||
      /[\p{Cc}\p{Cf}\p{Cs}\uFFFD]/u.test(value.replace(/[\r\n\t]/g, '')) ||
      /-----BEGIN [^-]*PRIVATE KEY|(?:password|api[_-]?key|secret|token)\s*[:=]\s*['"]?[^\s'"]{6}|\b(?:sk-|ghp_|AKIA)[a-z0-9_-]{12,}/i.test(value))
    throw refused();
  return value;
}

// A fixed wire grammar also rejects duplicate JSON keys and prose surrounding the object.
function proposedText(answer: string, path: string, original: string) {
  const invalid = () => new PreparationRefused('[opencode_denied] Expected one changed, bounded UTF-8 replacement for the approved path.');
  if (typeof answer !== 'string' || Buffer.byteLength(answer) > 32 * 1024 ||
      !/^\s*\{\s*"path"\s*:\s*"[^"\\]*"\s*,\s*"content"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/.test(answer)) throw invalid();
  try {
    const proposal = JSON.parse(answer);
    if (proposal.path !== path || proposal.content === original) throw invalid();
    return text(Buffer.from(proposal.content));
  } catch { throw invalid(); }
}

function mount(fd: number) {
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1];
  if (!id) throw refused();
  return id;
}

function identity(fd: number) {
  const st = fstatSync(fd, { bigint: true });
  return [st.dev, st.ino, st.birthtimeNs, st.mode, mount(fd)].join('/');
}

// Resolve every component from a pinned parent, including the managed storage root.
// Never open a racing device, FIFO or link for I/O.
function directory<T>(path: string, fn: (fd: number, chain: string) => T, root = path): T {
  if (path !== resolve(path) || path === '/' || /[\p{Cc}\p{Cf}]/u.test(path)) throw refused();
  let fd = pin('/');
  let chain = '';
  let device: string | undefined;
  let current = '';
  try {
    for (const part of path.slice(1).split('/')) {
      const next = pin(join(fdPath(fd), part));
      closeSync(fd);
      fd = next;
      if (!fstatSync(fd).isDirectory()) throw refused();
      current += '/' + part;
      if (current === root) device = mount(fd);
      if (device && mount(fd) !== device) throw refused();
      chain += ':' + identity(fd);
    }
    if (!device || readlinkSync(fdPath(fd)) !== path) throw refused();
    return fn(fd, chain);
  } finally { closeSync(fd); }
}

function bytes(fd: number, max = limit) {
  const st = fstatSync(fd);
  if (!st.isFile() || st.nlink !== 1 || st.size > max || (st.mode & 0o7000)) throw refused();
  const input = openSync(fdPath(fd), constants.O_RDONLY);
  try {
    const data = Buffer.alloc(st.size + 1);
    if (readSync(input, data) !== st.size) throw refused();
    return data.subarray(0, st.size);
  } finally { closeSync(input); }
}

function entry<T>(root: string, path: string, fn: (fd: number, chain: string) => T) {
  const absolute = join(root, path);
  return directory(dirname(absolute), (parent, chain) => {
    const fd = pin(join(fdPath(parent), basename(absolute)));
    try {
      if (mount(fd) !== mount(parent) || readlinkSync(fdPath(fd)) !== absolute) throw refused();
      return fn(fd, chain);
    } finally { closeSync(fd); }
  }, root);
}

function file(root: string, path: string) {
  return entry(root, path, (fd, chain) => {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.mode & 0o111n) throw refused();
    const content = text(bytes(fd));
    return { content, binding: hash([chain, identity(fd), stat.ctimeNs, hash(content)].join(':')) };
  });
}

// Never invoke Git in the source project. Even read-only Git discovery can
// consult includes, alternates or a promisor remote. Accept only a physical
// loose SHA-1 HEAD and bounded, hash-verified commit/tree objects on its mount.
function sourceHead(project: string, path: string, content: string) {
  const metadata = (name: string, max = 1024) => entry(project, '.git/' + name, fd => bytes(fd, max));
  const ref = metadata('HEAD').toString('utf8').trimEnd();
  const branch = /^ref: (refs\/heads\/[a-zA-Z0-9_-]+(?:[./][a-zA-Z0-9_-]+)*)$/.exec(ref);
  const head = branch ? metadata(branch[1]!).toString('utf8').trimEnd() : ref;
  function object(id: string, kind: 'commit' | 'tree') {
    if (!/^[0-9a-f]{40}$/.test(id)) throw refused();
    const max = 512 * 1024;
    const compressed = metadata('objects/' + id.slice(0, 2) + '/' + id.slice(2), max);
    const raw = inflateSync(compressed, { maxOutputLength: max });
    const offset = raw.indexOf(0);
    if (offset < 0 || raw.subarray(0, offset).toString() !== kind + ' ' + (raw.length - offset - 1) ||
        createHash('sha1').update(raw).digest('hex') !== id) throw refused();
    return raw.subarray(offset + 1);
  }
  let id = /^tree ([0-9a-f]{40})\n/.exec(object(head, 'commit').subarray(0, 46).toString())?.[1];
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    if (!id) throw refused();
    const tree = object(id, 'tree');
    const name = Buffer.from((index === parts.length - 1 ? '100644 ' : '40000 ') + part);
    id = undefined;
    for (let pos = 0; pos < tree.length;) {
      const nul = tree.indexOf(0, pos);
      if (nul < 0 || nul + 21 > tree.length) throw refused();
      if (tree.subarray(pos, nul).equals(name)) {
        if (id) throw refused();
        id = tree.subarray(nul + 1, nul + 21).toString('hex');
      }
      pos = nul + 21;
    }
  }
  const blob = createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0' + content).digest('hex');
  if (id !== blob) throw refused();
  return { head, ref };
}

// No PATH lookup, user/system Git configuration, inherited Git variables, hooks,
// remote transports, external diff or shell. Used only inside private storage.
function git(cwd: string, args: string[]) {
  try {
    return execFileSync('/usr/bin/git', ['--no-optional-locks', '--no-replace-objects', '--literal-pathspecs',
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
      cwd, encoding: 'utf8', timeout: 3000, maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
        GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1', LC_ALL: 'C',
        GIT_AUTHOR_NAME: 'Octopus', GIT_COMMITTER_NAME: 'Octopus',
        GIT_AUTHOR_EMAIL: 'octopus@localhost', GIT_COMMITTER_EMAIL: 'octopus@localhost' },
    });
  } catch { throw refused(); }
}

export function readEditSource(project: string, stateDir: string, path: string) {
  try { return inspectSource(project, stateDir, path); }
  catch { throw refused(); }
}

function inspectSource(project: string, stateDir: string, path: string) {
  editPath(path);
  if (process.platform !== 'linux' || project === stateDir || project.startsWith(stateDir + '/') || stateDir.startsWith(project + '/') ||
      isProtectedExternalReadPath(join(project, path), stateDir) || isProtectedExternalReadPath(project, stateDir)) throw refused();
  const storage = directory(stateDir, (fd, chain) => {
    const st = fstatSync(fd);
    if (st.uid !== process.getuid!() || (st.mode & 0o022)) throw refused();
    return chain;
  });
  const repo = directory(project, (fd, chain) => {
    if (lstatSync(join(fdPath(fd), '.worktreeinclude'), { throwIfNoEntry: false })) throw refused();
    return chain;
  });
  const admin = join(project, '.git');
  const gitDir = directory(admin, (fd, chain) => {
    for (const name of ['config', 'HEAD']) {
      const st = lstatSync(join(fdPath(fd), name));
      if (!st.isFile() || st.nlink !== 1) throw refused();
    }
    if (lstatSync(join(fdPath(fd), 'commondir'), { throwIfNoEntry: false })) throw refused();
    return chain;
  });
  for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
    directory(join(project, parent), fd => {
      if (lstatSync(join(fdPath(fd), '.git'), { throwIfNoEntry: false })) throw refused();
    }, project);
  }
  const original = file(project, path);
  const { head, ref } = sourceHead(project, path, original.content);
  return { project, stateDir, path, head, ...original, sha256: hash(original.content),
    projectId: hash(JSON.stringify([repo, gitDir, storage, ref])) };
}

type Source = ReturnType<typeof readEditSource>;

export function checkEditSource(before: Source) {
  const now = readEditSource(before.project, before.stateDir, before.path);
  if (now.head !== before.head || now.projectId !== before.projectId || now.binding !== before.binding) throw refused();
}

function location(stateDir: string, runId: string) {
  if (!/^lar-[0-9a-f]{12}$/.test(runId)) throw refused();
  return join(stateDir, 'opencode-edit-' + runId);
}

// Keep the complete private Git administration and checkout under one identity.
// Traversal is bounded and no user-provided path is ever used for recursive removal.
function inspect(root: string, options: { discard?: string; exclude?: string } = {}) {
  let count = 0;
  const digest = createHash('sha256');
  return directory(root, (fd, chain) => {
    const device = mount(fd);
    const pinned: number[] = [];
    const removals: { path: string; directory: boolean; id: string }[] = [];
    digest.update(chain);
    function walk(parent: number, prefix: string, depth: number) {
      if (depth > 12) throw refused();
      const dir = opendirSync(fdPath(parent));
      const names = [];
      try {
        for (let item; (item = dir.readSync());) {
          if (++count > 128 || !/^[a-zA-Z0-9._-]+$/.test(item.name)) throw refused();
          names.push(item.name);
        }
      } finally { dir.closeSync(); }
      for (const name of names.sort()) {
        const path = join(fdPath(parent), name);
        const entry = pin(path);
        pinned.push(entry);
        if (mount(entry) !== device) throw refused();
        const stat = fstatSync(entry, { bigint: true });
        const id = identity(entry);
        const relative = join(prefix, name);
        if (stat.isDirectory()) {
          digest.update(JSON.stringify([relative, id]));
          walk(entry, relative, depth + 1);
        } else if (relative !== options.exclude) {
          digest.update(JSON.stringify([relative, id, String(stat.ctimeNs), hash(bytes(entry, 128 * 1024))]));
        }
        removals.push({ path, directory: stat.isDirectory(), id });
      }
    }
    try {
      walk(fd, '', 0);
      const seal = digest.digest('hex');
      if (options.discard) {
        if (seal !== options.discard || readlinkSync(fdPath(fd)) !== root) throw refused();
        // Delete exactly the verified entries under still-open parents, leaves
        // first. A new or redirected entry cannot join this removal plan.
        for (const item of removals) {
          const current = pin(item.path);
          try {
            if (identity(current) !== item.id) throw refused();
            if (item.directory) rmdirSync(item.path);
            else unlinkSync(item.path);
          } finally { closeSync(current); }
        }
        if (readlinkSync(fdPath(fd)) !== root) throw refused();
        rmdirSync(root);
      }
      return seal;
    } finally { for (const entry of pinned) closeSync(entry); }
  });
}

export function createEditWorktree(source: Source, runId: string): LocalAgentWorktreeInfo {
  const root = location(source.stateDir, runId);
  const repoRoot = join(root, 'store.git');
  const path = join(root, 'checkout');
  const branch = 'octopus/' + runId;
  mkdirSync(root, { mode: 0o700 });
  const binding = directory(root, (_, chain) => chain);
  try {
    // One private baseline object graph, no clone, alternate, shared index,
    // checkout filters, worktreeinclude or writes to the project's .git.
    git(root, ['init', '--bare', '--template=', '--initial-branch=base', repoRoot]);
    const baseline = join(root, 'baseline');
    writeFileSync(baseline, source.content, { flag: 'wx', mode: 0o600 });
    const blob = git(repoRoot, ['hash-object', '-w', '--no-filters', '--', baseline]).trim();
    unlinkSync(baseline);
    git(repoRoot, ['update-index', '--add', '--cacheinfo', '100644', blob, source.path]);
    const tree = git(repoRoot, ['write-tree']).trim();
    const baseCommit = git(repoRoot, ['commit-tree', tree, '-m', 'Single-file review baseline']).trim();
    git(repoRoot, ['update-ref', 'refs/heads/base', baseCommit]);
    git(repoRoot, ['worktree', 'add', '-b', branch, path, baseCommit]);
    const registration = git(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
    if (!registration.split('\0\0').some(row => row === 'worktree ' + path + '\0HEAD ' + baseCommit + '\0branch refs/heads/' + branch) ||
        file(path, source.path).content !== source.content || directory(root, (_, chain) => chain) !== binding) throw refused();
    const directoryIdentity = directory(path, fd => {
      const { dev, ino } = fstatSync(fd, { bigint: true });
      return dev + '/' + ino;
    });
    return { repoRoot, baseCommit, branch, baseBranch: 'base', status: 'active', path, directoryIdentity,
      openCodeEdit: { file: source.path, project: source.project, head: source.head, seal: inspect(root) } };
  } catch {
    if (directory(root, (_, chain) => chain) === binding) {
      inspect(root, { discard: inspect(root) });
    }
    throw refused();
  }
}

export function checkEditWorktree(stateDir: string, runId: string, wt: LocalAgentWorktreeInfo) {
  const root = location(stateDir, runId);
  if (!wt.openCodeEdit || wt.status !== 'active' || wt.path !== join(root, 'checkout') ||
      wt.repoRoot !== join(root, 'store.git') || wt.branch !== 'octopus/' + runId ||
      !/^[0-9a-f]{40}$/.test(wt.baseCommit) || inspect(root) !== wt.openCodeEdit.seal) throw refused();
  return editPath(wt.openCodeEdit.file);
}

export function reviewEdit(stateDir: string, runId: string, wt: LocalAgentWorktreeInfo,
  mode: 'summary' | 'full' = 'full'): LocalAgentDiffResponse {
  const path = checkEditWorktree(stateDir, runId, wt);
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color'];
  const diff = git(wt.path, [...args, wt.baseCommit, '--', path]);
  const stats = git(wt.path, [...args, '--numstat', wt.baseCommit, '--', path]);
  checkEditWorktree(stateDir, runId, wt);
  const [add, del, file] = stats.trimEnd().split('\t');
  if (!diff || file !== path || !/^\d+$/.test(add!) || !/^\d+$/.test(del!)) throw refused();
  return { runId, worktree: wt, mode, hasChanges: true, truncated: false, diff: mode === 'full' ? diff : '',
    files: [{ path, status: 'modified', additions: Number(add), deletions: Number(del) }] };
}

export function discardEdit(stateDir: string, runId: string, wt: LocalAgentWorktreeInfo) {
  checkEditWorktree(stateDir, runId, wt);
  const root = location(stateDir, runId);
  inspect(root, { discard: wt.openCodeEdit!.seal });
}

export function applyEdit(source: Source, runId: string, wt: LocalAgentWorktreeInfo, answer: string, check: () => void) {
  const replacement = proposedText(answer, source.path, source.content);
  const root = location(source.stateDir, runId);
  checkEditSource(source);
  if (checkEditWorktree(source.stateDir, runId, wt) !== source.path) throw refused();
  const exclude = join('checkout', source.path);
  const unchanged = inspect(root, { exclude });
  const original = file(wt.path, source.path);
  if (original.content !== source.content) throw refused();
  // Never open the old inode for writing. Stage outside the checkout and rename
  // relative to pinned directories in the same synchronous authorization step.
  directory(root, parent => directory(dirname(join(wt.path, source.path)), target => {
    const temp = join(fdPath(parent), randomUUID());
    check();
    writeFileSync(temp, replacement, { mode: 0o600, flag: 'wx' });
    try {
      if (file(wt.path, source.path).binding !== original.binding || readlinkSync(fdPath(parent)) !== root ||
          readlinkSync(fdPath(target)) !== dirname(join(wt.path, source.path))) throw refused();
      check();
      renameSync(temp, join(fdPath(target), basename(source.path)));
    } finally {
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
    }
  }));
  if (file(wt.path, source.path).content !== replacement || inspect(root, { exclude }) !== unchanged) throw refused();
  const updated = { ...wt, openCodeEdit: { ...wt.openCodeEdit!, seal: inspect(root) } };
  reviewEdit(source.stateDir, runId, updated);
  return updated;
}
