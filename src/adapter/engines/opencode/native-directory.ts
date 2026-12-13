import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { OpenCodeFailure } from '../../../core/opencode.ts';
import { fdPath, mountId } from './workspace.ts';

export const pin = 0x200000 /* Linux O_PATH */ | constants.O_NOFOLLOW;
type Kind = 'state' | 'data';

// Validate the raw XDG path before any normalization can erase a traversal.
function nativeDirectoryPath(kind: Kind, home: string) {
  const state = kind === 'state';
  const xdg = state ? process.env.XDG_STATE_HOME : process.env.XDG_DATA_HOME;
  const root = xdg ? xdg.replace(/\/+$/, '') : home.replace(/\/+$/, '') + (state ? '/.local/state' : '/.local/share');
  const parts = root.slice(1).split('/');
  if ((!xdg && !home.startsWith('/')) || !root.startsWith('/') || root.length >= 4096 || /[\0\r\n]/.test(root) ||
      parts.length > 64 || parts.some(p => !p || p === '.' || p === '..'))
    throw new OpenCodeFailure(state ? 'opencode_state_directory' : 'opencode_data_directory');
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
      if (!st.isDirectory() || (!own && st.uid !== 0n)) throw new Error();
      if (index === parts.length - 1) {
        if (!own) throw new Error();
        if (kind === 'state' ? mode === 0o700 : !(mode & 0o022)) return { directory, path, st };
        // Do not require a specific umask: 0750 and 0770 are no less private
        // than 0775. Never extend this exception to special bits or public writes.
        const ordinary = (mode & 0o700) === 0o700 && !(mode & 0o7002);
        if (!ordinary || !privateMount || await mountId(directory) !== privateMount) throw new Error();
        return { directory, path, st, privateMount };
      }
      const stickyTemp = index === 1 && part === 'tmp' && st.uid === 0n && (mode & 0o1000);
      if (!stickyTemp && (mode & 0o022)) throw new Error();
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
  } catch {
    await directory?.close();
    signal.throwIfAborted();
    throw new OpenCodeFailure(kind === 'state' ? 'opencode_state_directory' : 'opencode_data_directory');
  }
}
