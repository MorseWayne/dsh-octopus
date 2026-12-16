import { openLoginWorkspace, openProjectionWorkspace, workspaceTool, type WorkspaceSetup } from './login-workspace.ts';
import { readOnlyShell } from './read-only-shell.ts';
import { contextProjection, projectionToolNames, shellToolName } from '../../dsh/opencode-projection.ts';
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readlink, realpath, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { catalogId } from '../../../core/opencode-providers.ts';
import { loginModel } from '../../../core/opencode-login.ts';
import { openCodeBuilds, OpenCodeFailure, workspaceGuard } from '../../../core/opencode.ts';
import { spawnOwnedProcess } from '../agy/acp/process-tree.ts';
import { exchange, type OpenCodeTurn } from './acp.ts';
import { modelSettings } from './catalog.ts';
import { nativeDirectoryPath, openNativeDirectory } from './native-directory.ts';
import type { OpenCodeMcpGrant } from './mcp.ts';
import type { LoginSelection } from './native-login.ts';
import { steerReceipt, type SteerReceipt, type LoginResult } from './login-history.ts';
import { steerLogin } from './login-steer.ts';
import type { LocalAgentExecutionRequest } from '../../dsh/local-agent-executor.ts';
import { openCodeCliFingerprint, snapshotOpenCodeCli } from './pinned-cli.ts';
import { assertTrustedDirectory, trustedFile } from './sandbox.ts';
import { fdPath, projectWorkspace } from './workspace.ts';

// 2.5.1 file-access authorizes internal reads relative to the session cwd.
// External reads also require external_directory, denied at both layers.
// No other file trees are mounted below the read-only /workspace.
const readable = ['.', 'README*.md', 'LICENSE', 'package.json', 'tsconfig.json',
  ...['src', 'test', 'tests', 'docs'].flatMap(dir => [dir, dir + '/*'])];

export function loginConfig(model: string, integration: string, mode: string,
  input: Pick<Input, 'submitProposal' | 'checkout' | 'context' | 'image' | 'systemInstructions' | 'projection' | 'shell'> = {}) {
  const { submitProposal: proposal, checkout: write, context, image, systemInstructions: extraSystem, projection, shell } = input;
  if (!loginModel(model) || !catalogId(integration)) throw new OpenCodeFailure('opencode_model');
  const provider = model.slice(0, model.indexOf('/'));
  if (proposal && write) throw new OpenCodeFailure('opencode_denied');
  if (shell && !projection) throw new OpenCodeFailure('opencode_denied');
  if (projection && (proposal || write || context || image)) throw new OpenCodeFailure('opencode_denied');
  if (context && (write || proposal || !context.context || !context.openLogin)) throw new OpenCodeFailure('opencode_denied');
  const paths = proposal || write || context || image ? [] : readable;
  const names = write ? [workspaceTool] : shell ? [...projectionToolNames, shellToolName]
    : projection ? projectionToolNames : context?.toolNames.map(name => context.serverName + '_' + name) ?? [];
  const permissions = [{ action: '*', resource: '*', effect: 'deny' },
    ...names.map(action => ({action, resource:'*', effect:'allow'})),
    ...paths.map(resource => ({ action: 'read', resource, effect: 'allow' }))];
  const settings = modelSettings(model);
  const baseSystem = image ? 'Inspect only the attached image. Do not call tools or repeat encoded data.' : write ? 'Use octopus_workspace for all project access. Inspect the isolated copy, edit files and run checks using Bash, Python or Node. No network. Report the files changed and the results of checks.'
    : context ? 'Inspect the approved DSH project sources with the supplied read-only tools. Summarize findings and cite paths or IDs. Never quote raw tool output.'
    : proposal ? 'Return only the requested replacement JSON. No tools or filesystem access.'
    : shell ? 'Use read, octopus_workspace_list, octopus_workspace_search and octopus_workspace_shell on the same filtered read-only /workspace. Only /tmp is writable and resets after each command. No network, Git history, host credentials or project writes.'
    : projection ? 'Use octopus_workspace_list and octopus_workspace_search for paged path discovery and literal text search. Use read for details. Only filtered files in /workspace are available. No shell or writes.'
    : 'Inspect the read-only source projection at /workspace with read. Report missing files and limits.';
  const cleanedExtra = !image && !proposal && extraSystem ? extraSystem.trim().slice(0, 4000) : '';
  const system = cleanedExtra && !cleanedExtra.includes(baseSystem) ? `${baseSystem}\n\n${cleanedExtra}` : (cleanedExtra || baseSystem);
  return {
    ...settings, enabled_providers: [provider], default_agent: mode,
    agents: { ...settings.agents, [mode]: { mode: 'primary', model, permissions, system } },
    update: 'disable', share: 'disabled', snapshots: false, automations: false, warming: false,
    permissions,
    policies: [
      ...['provider.use', 'integration.use', 'integration.connect', 'mcp.use', 'plugin.use', 'skill.use',
        'websearch.use', 'tool.use', 'experimental.permission.save', 'experimental.server.pair']
        .map(action => ({ action, resource: '*', effect: 'deny' })),
      { action: 'provider.use', resource: provider, effect: 'allow' },
      { action: 'integration.use', resource: integration, effect: 'allow' },
      { action: 'integration.use', resource: integration + '#*', effect: 'allow' },
      ...(names.length ? [{action:'mcp.use', resource:context?.serverName ?? 'octopus', effect:'allow'}] : []),
      ...names.map(name => ({action:'tool.use', resource:name + ':*', effect:'allow'})),
      ...paths.map(path => ({ action: 'tool.use', resource: 'read:' + path, effect: 'allow' })),
    ],
  };
}

type Input = Pick<OpenCodeTurn, 'onEvent' | 'turnSkill' | 'effort' | 'image' | 'turnIndex'> & {
  prompt: string;
  systemInstructions?: string;
  deferCommit?: boolean;
  retainData?(directory: FileHandle, verify: () => void): void;
  command: string; signal: AbortSignal; workspace: FileHandle; login: LoginSelection;
  checkWorkspace(completed?: boolean): void;
  submitProposal?: () => void;
  checkout?: string;
  projection?: boolean;
  shell?: boolean;
  context?: OpenCodeMcpGrant;
  setup?: WorkspaceSetup;
  direct?: boolean;
  requireLoad?: boolean;
  onLiveControl?: LocalAgentExecutionRequest['onLiveControl'];
};

const proxySchemes = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);
const loopbackNoProxy = ['localhost', '127.0.0.1', '::1'];

function validProxyUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    // Reject proxy URLs containing credentials to avoid exposing secrets via bwrap argv/env.
    if (parsed.username || parsed.password) return undefined;
    return proxySchemes.has(parsed.protocol) && parsed.hostname ? trimmed : undefined;
  } catch { return undefined; }
}

export function loginProxyEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [upper, lower] of [['HTTP_PROXY', 'http_proxy'], ['HTTPS_PROXY', 'https_proxy'], ['ALL_PROXY', 'all_proxy']] as const) {
    const u = validProxyUrl(source[upper]);
    const l = validProxyUrl(source[lower]);
    if (u || l) {
      out[upper] = u ?? l!;
      out[lower] = l ?? u!;
    }
  }
  if (!Object.keys(out).length) return out;
  const raw = [source.NO_PROXY, source.no_proxy]
    .filter((v): v is string => !!v && !/[\r\n\0]/.test(v))
    .flatMap(v => v.split(','))
    .map(v => v.trim())
    .filter(Boolean);
  const merged = [...new Set([...raw, ...loopbackNoProxy])].join(',');
  out.NO_PROXY = merged;
  out.no_proxy = merged;
  return out;
}

// systemd-resolved owns its generated stub. Never bind that service-writable
// file or accept an arbitrary symlink target. This sandbox shares the host's
// network namespace, so the fixed local stub works without any search domains.
export async function loginResolver(temp: string) {
  const path = '/etc/resolv.conf';
  const entry = await lstat(path);
  if (entry.isSymbolicLink() && entry.uid === 0 &&
      resolve('/etc', await readlink(path)) === '/run/systemd/resolve/stub-resolv.conf') {
    await assertTrustedDirectory('/etc', 0);
    const stub = join(temp, 'resolv.conf');
    await writeFile(stub, 'nameserver 127.0.0.53\n', { flag: 'wx', mode: 0o400 });
    return stub;
  }
  return trustedFile(path);
}

// The ACP server owns its login and history. Only this sandbox has both the
// OpenCode data directory and network. The inbox helper runs offline and the
// separate workspace command sandbox has no access to either.
export async function loginSession(input: Input) {
  const { command, login } = input;
  const interrupt = new AbortController();
  const signal = AbortSignal.any([input.signal, interrupt.signal]);
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || process.arch !== 'x64' || uid === undefined || uid !== process.geteuid?.() ||
      process.env.OPENCODE_DB || process.env.OPENCODE_TEST_HOME) throw new OpenCodeFailure('opencode_sandbox');
  let verifyData: (() => void) | undefined;
  const check = (finished = false) => {
    signal.throwIfAborted();
    login.check();
    input.checkWorkspace(finished);
    verifyData?.();
  };
  workspaceGuard('submit', check);
  const source = await realpath(fdPath(input.workspace));
  const storage = await openNativeDirectory('data', homedir(), uid, signal, source);
  const { path: data, st, directory } = storage;
  await using localDirectory = input.retainData ? undefined : directory;
  // Keep the original inode pinned across ACP cleanup and deferred publication.
  // A live catalog with the same model may belong to a replacement directory.
  verifyData = () => {
    try {
      const now = lstatSync(data, { bigint: true });
      if (nativeDirectoryPath(homedir()) === data && now.isDirectory() && now.dev === st.dev && now.ino === st.ino &&
          realpathSync.native(data) === data && realpathSync.native(fdPath(directory)) === data) return;
    } catch { /* Never expose native paths. */ }
    throw new OpenCodeFailure('opencode_session_mismatch');
  };
  input.retainData?.(directory, verifyData);
  const identity = [data, st.dev, st.ino].join('/');
  const { previous } = login;
  if (previous && previous.data !== identity) throw new OpenCodeFailure('opencode_session_mismatch');
  await login.preflight(signal);
  const bwrap = await trustedFile('/usr/bin/bwrap');
  const tempRoot = await realpath(tmpdir());
  await assertTrustedDirectory(tempRoot, uid);
  const temp = await mkdtemp(join(tempRoot, 'octo-login-'));
  let bridge: Awaited<ReturnType<typeof openLoginWorkspace>> | undefined;
  try {
    if (input.checkout) bridge = await openLoginWorkspace(input.checkout, signal, () => check(true), source, temp, input.setup, login.revalidate);
    const workspace = join(temp, 'workspace');
    const config = join(temp, 'opencode.json');
    const passwd = join(temp, 'passwd');
    const mode = previous?.mode ?? (input.checkout ? 'octopus-edit-' : 'octopus-read-') + randomBytes(12).toString('hex');
    const settings = loginConfig(login.model, login.integration, mode, input);
    await writeFile(config, JSON.stringify(settings), { flag: 'wx', mode: 0o400 });
    await writeFile(passwd, 'root:x:0:0:Octopus:/home/agent:/bin/false\n', { flag: 'wx', mode: 0o400 });
    await mkdir(workspace);
    // For a proposal the approved bytes are already in the prompt. No
    // checkout, repository metadata or sibling file enters the sandbox.
    if (!input.submitProposal && !bridge && !input.image) {
      const index = input.projection ? contextProjection() : undefined;
      await projectWorkspace(input.workspace, workspace, signal, index?.add ?? input.context?.context?.addFile)
        .catch(() => { throw new OpenCodeFailure('opencode_workspace'); });
      if (index) bridge = await openProjectionWorkspace(index, signal, () => check(true),
        input.shell ? await readOnlyShell(workspace) : undefined, login.revalidate);
    }
    const args = ['--unshare-all', '--share-net', '--unshare-user', '--disable-userns', '--die-with-parent',
      '--new-session', '--uid', '0', '--gid', '0', '--cap-drop', 'ALL', '--clearenv',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home/agent',
      '--perms', '0700', '--dir', '/tmp/runtime', '--perms', '0500', '--file', '3', '/bin/opencode',
      '--ro-bind', passwd, '/etc/passwd', '--ro-bind', config, '/etc/opencode/opencode.json', '--bind', data, '/native/opencode',
      '--ro-bind', workspace, '/workspace'];
    const env = {
      HOME: '/home/agent', PATH: '/bin', TMPDIR: '/tmp', PWD: '/workspace', XDG_RUNTIME_DIR: '/tmp/runtime',
      XDG_DATA_HOME: '/native', OPENCODE_CONFIG_CONTENT: JSON.stringify(settings),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_LSP: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
      ...loginProxyEnv(),
    };
    for (const [key, value] of Object.entries(env)) args.push('--setenv', key, value);
    const libs = ['libc.so.6', 'libpthread.so.0', 'libdl.so.2', 'libm.so.6', 'libssl.so.3', 'libcrypto.so.3'];
    for (const file of ['/lib64/ld-linux-x86-64.so.2', ...libs.map(lib => '/lib/x86_64-linux-gnu/' + lib),
      '/etc/ssl/certs/ca-certificates.crt', '/etc/hosts'])
      args.push('--ro-bind', await trustedFile(file), file);
    args.push('--ro-bind', await loginResolver(temp), '/etc/resolv.conf');
    args.push('--chdir', '/workspace', '--remount-ro', '/', '--', '/bin/opencode', 'acp');
    const digest = openCodeBuilds[login.version];
    const cli = await snapshotOpenCodeCli(command, digest,
      await openCodeCliFingerprint(command, digest), temp, signal);
    try {
      // bwrap resolves a path. Recheck after preflight, projection and CLI verification.
      const current = await openNativeDirectory('data', homedir(), uid, signal, source);
      await current.directory.close();
      if (current.path !== data || current.st.dev !== st.dev || current.st.ino !== st.ino)
        throw new OpenCodeFailure('opencode_session_mismatch');
      workspaceGuard('submit', check);
      const { child, stop } = spawnOwnedProcess(bwrap, args, '/', {}, { useDelegation: false, pinnedFile: cli.fd });
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      const steering = new AbortController();
      const live = AbortSignal.any([signal, steering.signal]);
      const receipts: SteerReceipt[] = [];
      let pending: Promise<boolean> | undefined;
      const onPrompt = (thread: string) => {
        if (!input.onLiveControl || input.image || input.submitProposal || input.context || input.turnSkill) return;
        input.onLiveControl({
          async steer(text, images) {
            if (live.aborted || images?.length || pending || receipts.length >= 32) return false;
            pending = (async () => {
              check(true);
              const target = await openNativeDirectory('data', homedir(), uid, live, source);
              await target.directory.close();
              if (target.path !== data || target.st.dev !== st.dev || target.st.ino !== st.ino) return false;
              const id = await steerLogin({ bwrap, args, cli, thread, mode, model: login.model,
                ...(input.effort && {effort:input.effort}), check: () => check(true) }, text, live);
              if (!id) return false;
              receipts.push(steerReceipt(id, text));
              return true;
            })();
            try { return await pending; } finally { pending = undefined; }
          },
          async interrupt() { interrupt.abort(); },
        });
      };
      const finishSteering = async () => {
        if (steering.signal.aborted) return;
        steering.abort();
        input.onLiveControl?.(undefined);
        await pending?.catch(() => {});
      };
      try {
        let completed: LoginResult | undefined;
        const result = await exchange(child, signal, {
          model: login.model, prompt: input.prompt, ...(input.effort && {effort:input.effort}), ...(input.image && {image:input.image}), checkWorkspace() { workspaceGuard('submit', check); input.submitProposal?.(); },
          ...(input.context && { mcp: input.context }), ...(previous && { thread: previous.thread }), ...(input.turnSkill && { turnSkill: input.turnSkill }),
          ...(input.turnIndex !== undefined && { turnIndex: input.turnIndex }),
          ...(input.onEvent && { onEvent: input.onEvent }),
        }, undefined, undefined, { mode, version: login.version, model: login.model, revalidate: login.revalidate, onPrompt,
          ...(previous && { previous }), ...(bridge && { bridge }), ...(input.submitProposal && { proposal: true }),
          ...(input.requireLoad && { requireLoad: true }), completed(value) { completed = value; } });
        await finishSteering();
        if (completed && receipts.length) completed.steers = receipts;
        workspaceGuard('finish', () => check(true));
        const bindOutcome = !input.image && !input.submitProposal && result.declared.loadSession && !!completed
          ? await login.bind(signal, result.thread, mode, identity, completed, input.deferCommit ? { deferCommit: true } : undefined)
          : false;
        const bound = Boolean(bindOutcome);
        const commitBinding = typeof bindOutcome === 'function' ? bindOutcome : undefined;
        workspaceGuard('commit', () => check(true));
        if (!bound && (previous || input.requireLoad)) throw new OpenCodeFailure('opencode_session_mismatch');
        return { ...result, bound, ...(commitBinding ? { commitBinding } : {}) };
      } finally { stop(); await finishSteering(); await closed; }
    } finally { await cli.close(); }
  } finally {
    try { await bridge?.close(); }
    finally { await rm(temp, { recursive: true, force: true }); }
  }
}
