import { stageNativeState } from './native-state.ts';
import { nativeProviderConfig, nativeProviderPort, nativeProviderRelay } from './native-provider.ts';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnOwnedProcess } from '../agy/acp/process-tree.ts';
import { exchange, type OpenCodeTurn } from './acp.ts';
import { checkSelection, modelSettings, readModelMetadata, type OpenCodeCatalogs } from './catalog.ts';
import { isOpenCodeModelId, OpenCodeFailure } from '../../../core/opencode.ts';
import { projectWorkspace } from './workspace.ts';
import { openCodeCliFingerprint, OPENCODE_ELF_SHA256, pinOpenCodeCli, snapshotOpenCodeCli } from './pinned-cli.ts';
import { imageConfig } from './image.ts';
import { deliverZenConfig, zenConfig, zenMount, zenTools, type ZenIdentity } from './zen.ts';
import { stageZenDatabase } from './zen-database.ts';
import { keylessMcpConfig, mcpPort } from './mcp.ts';
import { providerTunnel, proxyPort, proxyUrl } from './provider-tunnel.ts';
import type { OpenCodeLocalProvider } from '../../../core/local-agent-accounts.ts';
import { localProviderConfig, openLocalProvider } from './local-provider.ts';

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

export async function trustedFile(path: string, uid = 0) {
  const target = await realpath(path);
  const file = await lstat(target);
  if (!file.isFile() || (file.mode & 0o6022) || (file.uid !== 0 && file.uid !== uid)) throw new Error('Untrusted OpenCode runtime file: ' + path);
  await assertTrustedDirectory(dirname(target), uid);
  return target;
}

export interface SandboxSession extends OpenCodeTurn {
  command: string;
  signal: AbortSignal;
  catalogProbe?: true;
  workspace?: FileHandle;
  nativeWorkspace?: string;
  proposal?: { path: string; sha256: string };
  dataDir?: string;
  instructions?: string;
  identity?: ZenIdentity & { local?: OpenCodeLocalProvider };
}

type SessionResult = Awaited<ReturnType<typeof exchange>>;
type CatalogMode = 'keyless' | 'zen';

export async function sandboxSession(input: SandboxSession, createNativeRelay = nativeProviderRelay): Promise<SessionResult & OpenCodeCatalogs> {
  if (!input.catalogProbe) return launch(input, 'acp', createNativeRelay);
  const { command, signal } = input;
  const result = await launch({ command, signal }, 'acp');
  // Each pass has a new network namespace, empty home, DB and workspace.
  // No account service, provider socket, prompt, tool bridge or prior state.
  // Even if both price probes fail, emit unknown prices rather than legacy rows.
  const catalogs: OpenCodeCatalogs = { keylessCatalog: new Map() };
  for (const mode of ['keyless', 'zen'] as const) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    try {
      const models = await launch({ command, signal: deadline }, mode);
      if (mode === 'zen') catalogs.zenCatalog = models;
      else catalogs.keylessCatalog = models;
    } catch { signal.throwIfAborted(); } // One failed source cannot authorize the other.
  }
  return { ...result, ...catalogs };
}

function launch(input: SandboxSession, mode: CatalogMode): ReturnType<typeof readModelMetadata>;
function launch(input: SandboxSession, mode: 'acp', createNativeRelay?: typeof nativeProviderRelay): Promise<SessionResult>;
async function launch(input: SandboxSession, mode: CatalogMode | 'acp', createNativeRelay = nativeProviderRelay) {
  const catalog = mode !== 'acp';
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('OpenCode requires Linux x86-64');
  const { identity, image, nativeWorkspace } = input;
  const local = identity?.local;
  if (local && (input.mcp || input.turnSkill || !input.model || !local.models.includes(input.model)))
    throw new OpenCodeFailure('opencode_denied');
  if (nativeWorkspace && (identity || image || input.proposal || input.forkStage || input.mcp || input.turnSkill ||
      !input.workspace || !input.dataDir || !input.prompt || !input.checkWorkspace || !isOpenCodeModelId(input.model) || !input.selection))
    throw new OpenCodeFailure('opencode_denied');
  if (nativeWorkspace) await assertTrustedDirectory(nativeWorkspace, process.getuid!());
  if (image && (identity || input.forkStage || input.workspace || input.dataDir || input.instructions || input.mcp || input.turnSkill ||
      input.effort !== undefined || input.thread !== undefined || !input.prompt || !input.checkWorkspace))
    throw new OpenCodeFailure('opencode_image_scope');
  const imageSettings = image && imageConfig(input.model);
  if (input.forkStage && (identity || input.mcp || input.turnSkill || input.effort !== undefined || !input.dataDir || !input.workspace))
    throw new OpenCodeFailure('opencode_denied');
  if (input.proposal && (image || input.forkStage || identity || input.mcp || input.thread || input.turnSkill ||
      input.effort !== undefined || !input.workspace || !input.prompt || !input.checkWorkspace)) throw new OpenCodeFailure('opencode_denied');
  if (input.prompt !== undefined && !image) checkSelection(input.model, input.selection, !!identity, input.effort);
  const needsVerifiedCli = !!(catalog || nativeWorkspace || image || input.forkStage || input.mcp?.context || input.proposal || input.selection);
  if (identity && (input.prompt === undefined || !input.workspace || !input.dataDir || input.mcp?.context))
    throw new OpenCodeFailure('opencode_denied');
  if (identity) zenTools(input.mcp);
  // Trust the system installation only. PATH can supply the explicitly opted-in agent,
  // never the confinement executable or networking helper.
  const bwrap = await trustedFile('/usr/bin/bwrap');
  const tempRoot = await realpath(tmpdir());
  await assertTrustedDirectory(tempRoot, process.getuid!());
  const temp = await mkdtemp(join(tempRoot, 'octo-oc-'));
  let closeMcp: (() => Promise<void>) | undefined;
  let closeTunnel: (() => Promise<void>) | undefined;
  let database: Awaited<ReturnType<typeof stageZenDatabase>> | undefined;
  try {
    const workspace = join(temp, 'workspace');
    const config = join(temp, 'rules');
    await mkdir(workspace);
    await mkdir(config);
    if (input.thread && input.dataDir) {
      const saved = await lstat(join(input.dataDir, 'opencode.db')).catch(() => undefined);
      if (!saved?.isFile() || !saved.size) throw new OpenCodeFailure('opencode_session_missing');
    }
    if (identity) {
      database = await stageZenDatabase(input.dataDir!, input.thread !== undefined);
      await writeFile(join(config, 'opencode.json'), '', { mode: 0o400, flag: 'wx' });
    }
    const nativeState = nativeWorkspace && await stageNativeState(temp, input.dataDir!, !!input.thread);
    const data = (nativeState || database)?.data ?? input.dataDir ?? join(temp, 'data');
    if (!input.dataDir && !image && !catalog) await mkdir(data);
    await writeFile(join(config, 'AGENTS.md'), [
      nativeWorkspace ? 'Edit only the isolated workspace. Run local checks without installing dependencies or using the network. Report exact checks and results.'
        : image ? 'Only the attached image is available. Do not call tools or reproduce encoded image data.'
        : 'The workspace is a read-only source snapshot at /workspace. Report missing files and inspection limits.',
      input.instructions ?? '',
    ].join('\n\n') + '\n');
    await writeFile(join(temp, 'hosts'), '127.0.0.1 localhost\n');
    await writeFile(join(temp, 'passwd'), 'root:x:0:0:Octopus:/home/agent:/bin/sh\n');
    if (input.workspace && !nativeWorkspace) await projectWorkspace(input.workspace, workspace, input.signal, input.proposal ?? input.mcp?.context?.addFile).catch(() => {
      throw new OpenCodeFailure('opencode_workspace');
    });

    const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
      '--uid', '0', '--gid', '0', '--cap-drop', 'ALL', '--clearenv',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home/agent', '--perms', '0700', '--dir', '/tmp/runtime',
      // Copy the verified, unlinked snapshot into the private root before its
      // read-only remount. A bind-data executable may be unlaunchable (ENOENT).
      ...(identity || needsVerifiedCli ? ['--perms', '0500', '--file', '3'] : ['--ro-bind', '/proc/self/fd/3']),
      '/bin/opencode', '--ro-bind', config, '/rules',
      // The CLI stores ACP image parts in its own session DB. Never bind a host DB for these turns.
      ...(image || catalog ? ['--tmpfs', '/data'] : ['--bind', data, '/data']),
      nativeWorkspace ? '--bind' : '--ro-bind', nativeWorkspace ?? workspace, '/workspace', '--ro-bind', join(temp, 'hosts'), '/etc/hosts',
      '--ro-bind', join(temp, 'passwd'), '/etc/passwd'];
    if (identity) args.push(...zenMount);
    if (imageSettings) args.push('--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify(imageSettings));
    if (mode === 'zen') {
      // 2.5.1 hides paid rows when the key is absent or "public". A fixed
      // non-secret placeholder selects the bundled Zen catalog offline only.
      args.push('--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify({
        enabled_providers: ['opencode'], providers: { opencode: { settings: { apiKey: 'octopus-offline-catalog' } } },
      }));
    }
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
    if (nativeWorkspace) {
      args.splice(1, 0, '--unshare-net', '--unshare-pid');
      closeTunnel = await createNativeRelay(temp, input.model!, input.signal, input.checkWorkspace!);
      args.push('--ro-bind', join(temp, 'provider.sock'), '/provider.sock',
        '--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify(nativeProviderConfig(input.model!)),
        '--setenv', 'OPENCODE_DISABLE_LSP', '1');
    } else if (input.prompt !== undefined) {
      args.push('--ro-bind', join(temp, 'provider.sock'), '/provider.sock');
      if (!local) {
        closeTunnel = await providerTunnel(temp);
        args.push('--setenv', 'HTTPS_PROXY', proxyUrl, '--setenv', 'https_proxy', proxyUrl,
          '--setenv', 'NO_PROXY', 'localhost,127.0.0.1,::1', '--setenv', 'no_proxy', 'localhost,127.0.0.1,::1');
      }
    }
    // Plain text and skill turns also send history to auxiliary model calls.
    if (input.prompt !== undefined && !nativeWorkspace && !identity && !image && !input.mcp && !input.proposal && !input.forkStage)
      args.push('--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify(modelSettings(input.model!)));
    if (input.proposal || input.forkStage)
      args.push('--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify(keylessMcpConfig(undefined, input.model)));
    if (input.mcp) {
      closeMcp = await input.mcp.openSocket(temp, input.signal).catch(() => {
        throw new OpenCodeFailure('opencode_mcp_handshake');
      });
      args.push('--ro-bind', join(temp, 'mcp.sock'), '/mcp.sock');
      if (!identity) args.push('--setenv', 'OPENCODE_CONFIG_CONTENT', JSON.stringify(keylessMcpConfig(input.mcp, input.model, input.selection, input.effort)));
    }
    if (!nativeWorkspace) for (const lib of libs) args.push('--ro-bind', await trustedFile(libdir + lib), libdir + lib);
    const loader = '/lib64/ld-linux-x86-64.so.2';
    args.push('--ro-bind', await trustedFile(loader), loader,
      '--ro-bind', await trustedFile('/usr/bin/dash'), '/bin/sh',
      '--ro-bind', await trustedFile('/etc/ssl/certs/ca-certificates.crt'), '/etc/ssl/certs/ca-certificates.crt',
      '--chdir', '/workspace', '--remount-ro', '/', '--');
    if (nativeWorkspace) {
      // Only selected system tools and their libraries. No project dependencies or Git.
      const offset = args.indexOf('--chdir');
      const tools = ['/usr/bin/bash', '/usr/bin/cat', '/usr/bin/ls', '/usr/bin/sed', '/usr/bin/grep',
        '/usr/bin/mkdir', '/usr/bin/rm', '/usr/bin/find', '/usr/bin/env'];
      for (const tool of tools) args.splice(offset, 0, '--ro-bind', await trustedFile(tool), '/bin/' + tool.split('/').at(-1));
      const systemLibs = libdir.slice(0, -1);
      const libsPath = await realpath(systemLibs);
      await assertTrustedDirectory(libsPath, 0);
      args.splice(offset, 0, '--ro-bind', libsPath, systemLibs);
      const node = await trustedFile(process.execPath, process.getuid!()).catch(() => undefined);
      if (node) args.splice(offset, 0, '--ro-bind', node, '/bin/node');
      const python = await trustedFile('/usr/bin/python3').catch(() => undefined);
      if (python) {
        const library = '/usr/lib/' + python.split('/').at(-1);
        await assertTrustedDirectory(library, 0);
        args.splice(offset, 0, '--ro-bind', library, library, '--ro-bind', python, '/bin/python3');
      }
      // The native shell resolves through the sandbox's fixed PATH and HOME.
      args.splice(offset, 0, '--symlink', '/bin/env', '/usr/bin/env', '--setenv', 'SHELL', '/bin/bash');
    }
    const mcpListener = input.mcp
      ? `socat TCP4-LISTEN:${mcpPort},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/mcp.sock </dev/null >&2 & ` +
        `socat -u STDIN TCP4:127.0.0.1:${mcpPort},retry=20,interval=0.05 </dev/null || exit 1; `
      : '';
    const relayPort = nativeWorkspace ? nativeProviderPort : proxyPort;
    // Standalone /api/model can return an empty snapshot before plugins settle.
    // Warm the same isolated service and location; its connection file lives only in tmpfs.
    if (catalog) args.push('/bin/sh', '-c',
      `exec 3<&-; export OPENCODE_CONFIG_DIR=/tmp/runtime; /bin/opencode models >/dev/null && ` +
      `exec /bin/opencode api model.list --param 'location[directory]=/workspace'`);
    else if (input.prompt !== undefined) args.push('/bin/sh', '-c',
      `exec 3<&-${identity ? ' 4<&-' : ''}; ${mcpListener}socat TCP4-LISTEN:${relayPort},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/provider.sock </dev/null >&2 & ` +
      `socat -u STDIN TCP4:127.0.0.1:${relayPort},retry=20,interval=0.05 </dev/null && exec /bin/opencode acp`);
    else args.push('/bin/sh', '-c', `exec 3<&-; ${mcpListener}socat -V >/dev/null && exec /bin/opencode acp`);
    input.signal.throwIfAborted();
    const cli = identity
      ? await snapshotOpenCodeCli(input.command, identity.digest, identity.binding, temp, input.signal)
      : needsVerifiedCli
        ? await snapshotOpenCodeCli(input.command, OPENCODE_ELF_SHA256,
          await openCodeCliFingerprint(input.command, OPENCODE_ELF_SHA256), temp, input.signal)
        : await pinOpenCodeCli(input.command);
    try {
      const secret = await identity?.readKey();
      const settings = local ? localProviderConfig(local, input.model!)
        : identity ? zenConfig(input.model!, secret!, input.mcp, input.selection, input.effort) : undefined;
      const provider = local && await openLocalProvider(temp, local, input.model!, secret!, input.signal);
      if (provider) closeTunnel = provider.close;
      input.signal.throwIfAborted();
      const { child, stop } = spawnOwnedProcess(bwrap, args, '/', {}, {
        useDelegation: false, pinnedFile: cli.fd, dataPipe: !!identity,
      });
      const closed = new Promise<void>(r => child.once('close', () => r()));
      let result;
      try {
        if (catalog) return await readModelMetadata(child, input.signal, mode);
        const [reply] = await Promise.all([exchange(child, input.signal, input, secret, provider),
          settings && deliverZenConfig(child, settings)]);
        result = reply;
      } finally { stop(); await closed; }
      if (nativeState) await nativeState.commit(input.signal, input.checkWorkspace!);
      if (database) await database.commit(secret!, input.signal);
      return result;
    } finally { await cli.close(); }
  } finally {
    try { await closeMcp?.(); }
    finally {
      try { await closeTunnel?.(); }
      finally {
        try { await database?.close(); }
        finally { await rm(temp, { recursive: true, force: true }); }
      }
    }
  }
}
