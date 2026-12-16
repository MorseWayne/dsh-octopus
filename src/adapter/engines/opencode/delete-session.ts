import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { NativeStorage } from '../../../core/local-agents.ts';
import type { AgentConfinement } from '../../sandbox/types.ts';
import { buildOpenCodeEnv } from './dialect.ts';
import { openNativeDirectory } from './native-directory.ts';

export async function deleteOpenCodeSession(stateDir: string, confinement: AgentConfinement,
  request: { threadId: string; command: string; nativeStorage?: NativeStorage; cwd?: string; signal: AbortSignal }) {
  const { threadId, command, nativeStorage } = request;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,191}$/.test(threadId) || !isAbsolute(command) || !confinement.canConfine())
    return 'skipped';
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  const data = await openNativeDirectory('data', homedir(), process.getuid?.() ?? 0, signal, request.cwd, { stateDir, nativeStorage });
  // A force-forgotten worktree may no longer exist. Never load project config
  // or execute a deletion in an untrusted project directory.
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'octopus-delete-'));
  try {
    const launch = await confinement.prepare([command, 'session', 'delete', threadId], {
      stateDir, sessionId: 'opencode-delete', mode: 'read-only', network: 'none', workspaceRoot,
      activeAccountHome: data.path, engineWritableRoots: [data.path], executablePath: command,
    }, signal);
    const [bin, ...args] = launch.argv;
    if (!bin || launch.enforcement !== 'full') return 'skipped';
    signal.throwIfAborted();
    try {
      await promisify(execFile)(bin, args, { cwd: launch.cwd, env: buildOpenCodeEnv(data.path, {}, nativeStorage),
        signal, timeout: 4000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
      return 'deleted';
    } catch (error) {
      signal.throwIfAborted();
      const { stdout, stderr } = error as { stdout?: string; stderr?: string };
      const output = [stdout, stderr].join(' ');
      if (/unknown (?:command|argument|subcommand)|unrecognized subcommand|not supported|unsupported/i.test(output)) return 'unsupported';
      if (/session.*(?:not found|does not exist)|no such session|unknown session|already deleted/i.test(output)) return 'already_missing';
      if (/\b(?:busy|active)\b/i.test(output)) return 'busy';
      return 'failed';
    }
  } finally { await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {}); }
}
