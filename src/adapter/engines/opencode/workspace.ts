import { projectedText } from '../../dsh/opencode-projection.ts';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, opendir, readFile, realpath, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

export const fdPath = (handle: FileHandle) => '/proc/self/fd/' + handle.fd;
export const mountId = async (handle: FileHandle) => {
  const id = /^mnt_id:\s*(\d+)$/m.exec(await readFile('/proc/self/fdinfo/' + handle.fd, 'utf8'))?.[1];
  if (!id) throw new Error('Cannot verify OpenCode workspace mount');
  return id;
};

/** Bind the grant to a directory on the owning project's mount. Recheck this
 * identity against the open projection fd, even for a fresh session. */
export async function authorizeBridgeWorkspace(root: string, cwd: string) {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const outside = () => new Error('Required OpenCode MCP workspace is outside the owning session workspace.');
  const within = (base: string, target: string) => {
    const child = relative(base, target);
    return !isAbsolute(child) && child.split('/')[0] !== '..';
  };
  const canonicalRoot = await realpath(root);
  if (!within(root, cwd) && !within(canonicalRoot, cwd)) throw outside();
  const owner = await open(canonicalRoot, flags);
  try {
    const target = await realpath(cwd);
    if (!within(canonicalRoot, target)) throw outside();
    const workspace = await open(target, flags);
    try {
      const path = await realpath(fdPath(workspace));
      if (!within(await realpath(fdPath(owner)), path) || await mountId(owner) !== await mountId(workspace)) throw outside();
      const { dev, ino } = await workspace.stat({ bigint: true });
      return { path, dev, ino };
    } finally { await workspace.close(); }
  } finally { await owner.close(); }
}
const rootFiles = /^(README(?:\.[a-zA-Z-]+)?\.md|LICENSE|package\.json|tsconfig\.json)$/;
const sourceFile = /\.(?:[cm]?[jt]sx?|md|py|rs|go|java|css|html|c|cpp|h)$/i;

// Copy through pinned Linux file descriptors. A path replacement, symlink, bind mount,
// hard link or socket must never turn a workspace entry into access to a host resource.
export async function projectWorkspace(root: FileHandle, dest: string, signal: AbortSignal,
  mode?: { path: string; sha256: string } | ((path: string, data: Buffer) => void)) {
  const proposal = typeof mode === 'function' ? undefined : mode;
  let projected = false;
  const sourceMount = await mountId(root);
  let entries = 0;
  let bytes = 0;
  async function visit(dir: FileHandle, target: string, depth: number) {
    for await (const entry of await opendir(fdPath(dir))) {
      signal.throwIfAborted();
      if (++entries > 30000 || depth > 32) throw new Error('OpenCode workspace exceeds projection limits');
      if (entry.name.startsWith('.') || ['node_modules', 'AGENTS.md', 'CLAUDE.md'].includes(entry.name)) continue;
      const directory = entry.isDirectory();
      if (proposal) {
        const path = relative(dest, join(target, entry.name));
        if (directory ? !proposal.path.startsWith(path + '/') : path !== proposal.path) continue;
      }
      if (depth === 0 && !(directory ? ['src', 'docs', 'test', 'tests'].includes(entry.name) : rootFiles.test(entry.name))) continue;
      if (!directory && (!entry.isFile() || (depth > 0 && !sourceFile.test(entry.name)))) continue;
      // O_PATH pins even a racing special file without opening its device driver.
      const pinned = await open(join(fdPath(dir), entry.name), 0x200000 /* Linux O_PATH */ | constants.O_NOFOLLOW);
      try {
        const st = await pinned.stat();
        if (await mountId(pinned) !== sourceMount) continue;
        const out = join(target, entry.name);
        if (directory && st.isDirectory()) {
          await visit(pinned, out, depth + 1);
        } else if (!directory && st.isFile() && st.nlink === 1 && st.size <= 1024 * 1024) {
          if ((bytes += st.size) > 32 * 1024 * 1024) throw new Error('OpenCode workspace exceeds 32 MiB');
          const input = await open(fdPath(pinned), 'r');
          try {
            const data = Buffer.alloc(st.size);
            const { bytesRead } = await input.read(data);
            if (bytesRead !== st.size) throw new Error('OpenCode workspace changed during projection');
            if (proposal && createHash('sha256').update(data).digest('hex') !== proposal.sha256)
              throw new Error('OpenCode proposal source changed');
            const path = relative(dest, out);
            // Materialize only admitted files and their ancestors. Even an
            // empty directory name can leak a rejected path to read or find.
            if (!proposal && projectedText(path, data) === undefined) continue;
            await mkdir(dirname(out), { recursive: true, mode: 0o700 });
            projected = true;
            await writeFile(out, data, { flag: 'wx', mode: 0o400 });
            if (typeof mode === 'function') mode(path, data);
          } finally { await input.close(); }
        }
      } finally { await pinned.close(); }
    }
  }
  await visit(root, dest, 0);
  if (proposal && !projected) throw new Error('OpenCode proposal source unavailable');
}
