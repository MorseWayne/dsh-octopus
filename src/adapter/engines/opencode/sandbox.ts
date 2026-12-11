import { lstat, mkdir, mkdtemp, realpath, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnOwnedProcess } from '../agy/acp/process-tree.ts';
import { exchange, type OpenCodeTurn } from './acp.ts';
import { projectWorkspace } from './workspace.ts';
import { pinOpenCodeCli } from './pinned-cli.ts';
import { providerTunnel, proxyPort, proxyUrl } from './provider-tunnel.ts';

// Paths passed to bwrap must stay under non-replaceable ancestors after validation.
export async function assertTrustedDirectory(path: string, uid: number, systemUid = 0) {
  for (let parent = path; ; parent = dirname(parent)) {
    const dir = await lstat(parent);
    const stickyTemp = parent === '/tmp' && dir.uid === systemUid && (dir.mode & 0o1000);
    if (!dir.isDirectory() || (!stickyTemp && (dir.mode & 0o022)) || (dir.uid !== systemUid && dir.uid !== uid))
      throw new Error('Untrusted OpenCode directory: ' + parent);
    if (parent === '/') return;
  }
}

async function trustedFile(path: string, uid = 0) {
  const target = await realpath(path);
  const file = await lstat(target);
  if (!file.isFile() || (file.mode & 0o6022) || (file.uid !== 0 && file.uid !== uid)) throw new Error('Untrusted OpenCode runtime file: ' + path);
  await assertTrustedDirectory(dirname(target), uid);
  return target;
}

export interface SandboxSession extends OpenCodeTurn {
  command: string;
  signal: AbortSignal;
  workspace?: FileHandle;
  dataDir?: string;
  instructions?: string;
}

export async function sandboxSession(input: SandboxSession) {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('OpenCode requires Linux x86-64');
  // Trust the system installation only. PATH can supply the explicitly opted-in agent,
  // never the confinement executable or networking helper.
  const bwrap = await trustedFile('/usr/bin/bwrap');
  const tempRoot = await realpath(tmpdir());
  await assertTrustedDirectory(tempRoot, process.getuid!());
  const temp = await mkdtemp(join(tempRoot, 'octo-oc-'));
  let closeTunnel: (() => Promise<void>) | undefined;
  try {
    const workspace = join(temp, 'workspace');
    const config = join(temp, 'rules');
    await mkdir(workspace);
    await mkdir(config);
    const data = input.dataDir ?? join(temp, 'data');
    if (!input.dataDir) await mkdir(data);
    await writeFile(join(config, 'AGENTS.md'), [
      'The workspace is a read-only source snapshot at /workspace. Report missing files and inspection limits.',
      input.instructions ?? '',
    ].join('\n\n') + '\n');
    await writeFile(join(temp, 'hosts'), '127.0.0.1 localhost\n');
    await writeFile(join(temp, 'passwd'), 'root:x:0:0:Octopus:/home/agent:/bin/sh\n');
    if (input.workspace) await projectWorkspace(input.workspace, workspace, input.signal);

    const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
      '--uid', '0', '--gid', '0', '--cap-drop', 'ALL', '--clearenv',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home/agent', '--perms', '0700', '--dir', '/tmp/runtime',
      '--ro-bind', '/proc/self/fd/3', '/bin/opencode', '--ro-bind', config, '/rules', '--bind', data, '/data',
      '--ro-bind', workspace, '/workspace', '--ro-bind', join(temp, 'hosts'), '/etc/hosts',
      '--ro-bind', join(temp, 'passwd'), '/etc/passwd'];
    const env = {
      HOME: '/home/agent', PATH: '/bin', SHELL: '/bin/sh', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp/runtime', OPENCODE_DB: '/data/opencode.db',
      OPENCODE_CONFIG_DIR: '/rules', OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    };
    for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
    const libdir = '/lib/x86_64-linux-gnu/';
    const libs = ['libc.so.6', 'libpthread.so.0', 'libdl.so.2', 'libm.so.6', 'libssl.so.3', 'libcrypto.so.3'];
    // libwrap is optional on some distro builds of socat.
    try { await lstat(libdir + 'libwrap.so.0'); libs.push('libwrap.so.0'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    args.push('--ro-bind', await trustedFile('/usr/bin/socat'), '/bin/socat');
    if (input.prompt !== undefined) {
      closeTunnel = await providerTunnel(temp);
      args.push('--ro-bind', join(temp, 'provider.sock'), '/provider.sock',
        '--setenv', 'HTTPS_PROXY', proxyUrl, '--setenv', 'https_proxy', proxyUrl,
        '--setenv', 'NO_PROXY', 'localhost,127.0.0.1,::1', '--setenv', 'no_proxy', 'localhost,127.0.0.1,::1');
    }
    for (const lib of libs) args.push('--ro-bind', await trustedFile(libdir + lib), libdir + lib);
    const loader = '/lib64/ld-linux-x86-64.so.2';
    args.push('--ro-bind', await trustedFile(loader), loader,
      '--ro-bind', await trustedFile('/usr/bin/dash'), '/bin/sh',
      '--ro-bind', await trustedFile('/etc/ssl/certs/ca-certificates.crt'), '/etc/ssl/certs/ca-certificates.crt',
      '--chdir', '/workspace', '--remount-ro', '/', '--');
    if (input.prompt !== undefined) args.push('/bin/sh', '-c',
      `exec 3<&-; socat TCP4-LISTEN:${proxyPort},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/provider.sock </dev/null >&2 & ` +
      `socat -u STDIN TCP4:127.0.0.1:${proxyPort},retry=20,interval=0.05 </dev/null && exec /bin/opencode acp`);
    else args.push('/bin/sh', '-c', 'exec 3<&-; socat -V >/dev/null && exec /bin/opencode acp');
    input.signal.throwIfAborted();
    const cli = await pinOpenCodeCli(input.command);
    try {
      const { child, stop } = spawnOwnedProcess(bwrap, args, '/', {}, { useDelegation: false, pinnedFile: cli.fd });
      const closed = new Promise<void>(r => child.once('close', () => r()));
      try { return await exchange(child, input.signal, input); }
      finally { stop(); await closed; }
    } finally { await cli.close(); }
  } finally {
    try { await closeTunnel?.(); }
    finally { await rm(temp, { recursive: true, force: true }); }
  }
}
