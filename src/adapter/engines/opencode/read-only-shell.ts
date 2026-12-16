import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenCodeFailure } from '../../../core/opencode.ts';
import { assertTrustedDirectory, trustedFile } from './sandbox.ts';

const tools = ['cat', 'ls', 'find', 'grep', 'sed', 'head', 'tail', 'wc', 'sort'];
const library = '/lib/x86_64-linux-gnu/';
const loader = '/lib64/ld-linux-x86-64.so.2';
const ready = 'octopus-shell-ready\n';
const outputLimit = 16 * 1024;
const failed = () => new OpenCodeFailure('opencode_workspace_execution');

// Only called with the private, filtered snapshot. No host shell, login
// process, provider socket, Git metadata or dependency mount is shared.
export async function readOnlyShell(snapshot: string) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() !== process.geteuid?.())
    throw failed();
  const limiter = await trustedFile('/usr/bin/prlimit');
  const args = ['--as=268435456', '--cpu=5', '--core=0', '--fsize=4194304', '--nofile=64',
    '--', await trustedFile('/usr/bin/bwrap'), '--unshare-all', '--unshare-user', '--unshare-net', '--unshare-pid',
    '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
    '--setenv', 'PATH', '/bin', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'LC_ALL', 'C',
    '--size', '16777216', '--tmpfs', '/tmp', '--dev-bind', '/dev/null', '/dev/null',
    '--ro-bind', limiter, '/bin/prlimit', '--ro-bind', snapshot, '/workspace', '--ro-bind', await trustedFile('/usr/bin/dash'), '/bin/sh'];
  for (const tool of tools) args.push('--ro-bind', await trustedFile('/usr/bin/' + tool), '/bin/' + tool);
  for (const file of [loader, ...['libc.so.6', 'libsmartcols.so.1', 'libselinux.so.1', 'libpcre2-8.so.0', 'libacl.so.1', 'libcrypto.so.3'].map(n => library + n)])
    args.push('--ro-bind', await trustedFile(file), file);
  // Suppress launcher diagnostics (which may contain host paths). A command
  // returning nonzero after successful isolation is a normal tool result.
  // Linux checks the caller's NPROC against the innermost ucount, then
  // each parent's count against the limit saved at user namespace creation.
  // Lower both limits only after bwrap creates the private namespace.
  args.push('--chdir', '/workspace', '--remount-ro', '/', '--',
    '/bin/prlimit', '--nproc=32:32', '--', '/bin/sh', '-c',
    'printf "' + ready + '"; exec /bin/sh -c "$1"', 'sh');
  return (script: string, signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(limiter, [...args, script], { env: {}, cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => { child.kill('SIGKILL'); };
    let timedOut = false, truncated = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, 10_000);
    signal.addEventListener('abort', stop, { once: true });
    let remaining = outputLimit + ready.length;
    function collect(stream: NodeJS.ReadableStream) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => {
        if (truncated) return;
        chunks.push(chunk.subarray(0, remaining));
        remaining -= chunk.length;
        if (remaining < 0) { truncated = true; stop(); }
      });
      return () => Buffer.concat(chunks).toString('utf8');
    }
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    child.once('error', () => reject(failed()));
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      const out = stdout();
      if (signal.aborted || !out.startsWith(ready)) return reject(failed());
      resolve(JSON.stringify({ exitCode: timedOut ? 124 : truncated ? 125 : code ?? 1,
        stdout: out.slice(ready.length), stderr: stderr(), ...(timedOut && { timedOut }), ...(truncated && { truncated }) }));
    });
  });
}

// Exercise the actual launcher and every selected executable, never PATH or
// a version string. Failure disables this operation alone.
export async function probeReadOnlyShell(signal: AbortSignal): Promise<boolean> {
  try {
    signal.throwIfAborted();
    const root = await realpath(tmpdir());
    await assertTrustedDirectory(root, process.getuid!());
    const temp = await mkdtemp(join(root, 'octo-ro-probe-'));
    try {
      const snapshot = join(temp, 'snapshot');
      await mkdir(snapshot);
      await writeFile(join(snapshot, 'sample'), 'witness\n');
      const run = await readOnlyShell(snapshot);
      const result = JSON.parse(await run([
        'set -e', 'test "$PWD" = /workspace', 'test -z "${HOME+x}"',
        'test ! -e /proc', 'test ! -e /native', 'test ! -e /workspace/.git',
        'if (echo bad >sample) 2>/dev/null; then exit 1; fi',
        'if (echo bad >new) 2>/dev/null; then exit 1; fi',
        ...tools.map(name => name + ' --version >/dev/null'),
        // Confirm both a working fork and enforced denial. The inner shell
        // must have started, so a missing or broken limiter cannot pass.
        'cat sample >/tmp/copy',
        `if proof=$(/bin/prlimit --nproc=1:1 -- /bin/sh -c 'printf entered; /bin/cat /dev/null; printf forked' 2>/dev/null); then exit 1; fi`,
        'test "$proof" = entered', 'grep -x witness /tmp/copy',
      ].join('\n'), AbortSignal.any([signal, AbortSignal.timeout(4000)])));
      return result.exitCode === 0 && result.stdout === 'witness\n' && !result.stderr;
    } finally { await rm(temp, { recursive: true, force: true }); }
  } catch { return false; }
}
