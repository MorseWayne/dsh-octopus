import { mkdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { OpenCodeFailure } from '../../../core/opencode.ts';

/** Resolves the native OpenCode data directory (`$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`). */
export function nativeDirectoryPath(home: string): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const root = xdg ? xdg.replace(/\/+$/, '') : join(home.replace(/\/+$/, ''), '.local', 'share');
  if (!root || root.length >= 4096 || /[\0\r\n]/.test(root)) {
    throw new OpenCodeFailure('opencode_data_directory');
  }
  return resolve(root, 'opencode');
}

/**
 * Ensures and verifies the native OpenCode data directory exists and does not overlap `workspace`.
 * Replaces Linux-only `O_PATH` + `mnt_id` ancestor traversal with a portable directory check.
 */
export async function openNativeDirectory(
  _kind: 'data',
  home: string,
  _uid: number,
  signal: AbortSignal,
  workspace?: string,
) {
  signal.throwIfAborted();
  const target = nativeDirectoryPath(home);
  try {
    await mkdir(target, { recursive: true, mode: 0o700 });
    const canonical = await realpath(target);
    if (
      workspace &&
      (workspace === '/' ||
        `${workspace}/`.startsWith(`${canonical}/`) ||
        `${canonical}/`.startsWith(`${workspace}/`))
    ) {
      throw new OpenCodeFailure('opencode_workspace');
    }
    const st = await stat(canonical, { bigint: true });
    if (!st.isDirectory()) throw new OpenCodeFailure('opencode_data_directory');
    return {
      path: canonical,
      st,
      directory: {
        async close() {},
        async [Symbol.asyncDispose]() {},
      },
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof OpenCodeFailure) throw error;
    throw new OpenCodeFailure('opencode_data_directory');
  }
}
