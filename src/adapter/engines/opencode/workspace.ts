import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';

/** Verifies `cwd` stays inside the owning session's canonical workspace root. */
export async function authorizeBridgeWorkspace(root: string, cwd: string) {
  const outside = () => new Error('Required OpenCode MCP workspace is outside the owning session workspace.');
  const within = (base: string, target: string) => {
    const child = relative(base, target);
    return !isAbsolute(child) && child.split('/')[0] !== '..';
  };
  const canonicalRoot = await realpath(root);
  const canonicalTarget = await realpath(cwd);
  if (!within(canonicalRoot, canonicalTarget)) throw outside();
  const st = await stat(canonicalTarget, { bigint: true });
  if (!st.isDirectory()) throw outside();
  return { path: canonicalTarget, dev: st.dev, ino: st.ino };
}
