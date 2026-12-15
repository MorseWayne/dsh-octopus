import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { OpenCodeFailure, type StateDirectoryReason } from '../../../core/opencode.ts';
import { fdPath, mountId } from './workspace.ts';

export const pin = 0x200000 /* Linux O_PATH */ | constants.O_NOFOLLOW;
type Kind = 'state' | 'data';

function directoryFailure(kind: Kind, reason?: StateDirectoryReason) {
  return kind === 'state' ? new OpenCodeFailure('opencode_state_directory', reason)
    : new OpenCodeFailure('opencode_data_directory');
}

function pathFailure(error: unknown) {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case 'ENOENT': return 'missing';
    case 'EPERM': case 'EACCES': return 'access';
    case 'ELOOP': case 'ENOTDIR': return 'path';
  }
}

// Validate the raw XDG path before any normalization can erase a traversal.
function nativeDirectoryPath(kind: Kind, home: string) {
  const state = kind === 'state';
  const xdg = state ? process.env.XDG_STATE_HOME : process.env.XDG_DATA_HOME;
  const root = xdg ? xdg.replace(/\/+$/, '') : home.replace(/\/+$/, '') + (state ? '/.local/state' : '/.local/share');
  const parts = root.slice(1).split('/');
  if ((!xdg && !home.startsWith('/')) || !root.startsWith('/') || root.length >= 4096 || /[\0\r\n]/.test(root) ||
      parts.length > 64 || parts.some(p => !p || p === '.' || p === '..'))
    throw directoryFailure(kind, 'path');
  return root + '/opencode';
}

// Only native OpenCode may use a group-writable leaf. Walk from / through
// pinned parents so a link or a concurrent rename cannot redirect a lookup.
export async function openNativeDirectory(kind: Kind, home: string, uid: number, signal: AbortSignal, workspace?: string) {
  const path = nativeDirectoryPath(kind, home);
  if (workspace && (workspace === '/' || (workspace + '/').startsWith(path + '/') || (path + '/').startsWith(workspace + '/')))
    throw new OpenCodeFailure('opencode_workspace');
  let directory: FileHandle | undefined;
  let privateMount: string | undefined;
  try {
    const parts = path.split('/');
    for (const [index, part] of parts.entries()) {
      signal.throwIfAborted();
      const parent = directory;
      directory = await open(parent ? fdPath(parent) + '/' + part : '/', pin | constants.O_DIRECTORY);
      await parent?.close();
      const st = await directory.stat({ bigint: true });
      const own = st.uid === BigInt(uid);
      const mode = Number(st.mode & 0o7777n);
      if (!st.isDirectory()) throw directoryFailure(kind, 'path');
      if (index === parts.length - 1) {
        if (!own) throw directoryFailure(kind, 'owner');
        // Keep the existing data policy. State leaves also reject special bits.
        if (!(mode & 0o022) && (kind === 'data' || !(mode & 0o7000))) return { directory, path, st };
        if ((mode & 0o700) !== 0o700 || (mode & 0o7002)) throw directoryFailure(kind, 'mode');
        // Only group-writable leaves rely on the private ancestor.
        if (!privateMount || await mountId(directory).catch(() => undefined) !== privateMount)
          throw directoryFailure(kind, 'group');
        return { directory, path, st, privateMount };
      }
      const stickyTemp = index === 1 && part === 'tmp' && st.uid === 0n && (mode & 0o1000);
      if ((!own && st.uid !== 0n) || (!stickyTemp && (mode & 0o022))) throw directoryFailure(kind, 'parent');
      // A bind mount may have the same device number. Missing mount evidence
      // disables the exception without changing access to already safe leaves.
      const privateParent = own && mode === 0o700;
      if (privateParent || privateMount) {
        const mount = await mountId(directory).catch(() => undefined);
        if (privateParent) privateMount = mount;
        else if (mount !== privateMount) privateMount = undefined;
      }
    }
    throw new Error();
  } catch (error) {
    await directory?.close();
    signal.throwIfAborted();
    if (error instanceof OpenCodeFailure) throw error;
    throw directoryFailure(kind, pathFailure(error));
  }
}
