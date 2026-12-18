import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, type ToolExecution } from '@deepseek-ai/dsh-tools';
import type { AccountProfileConfig } from '../src/core/agy-types.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import {
  createDefaultHostCapabilitiesConfig,
  createDefaultLocalAgentsConfig,
} from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import type { HandoffQueueHost } from '../src/adapter/dsh/dispatch/handoff-queue.ts';
import {
  buildCoordinatorBwrapMaskArgs,
  buildDelegatedBwrapMaskArgs,
} from '../src/adapter/sandbox/bwrap-masks.ts';
import type { ProtectedRootOptions } from '../src/adapter/sandbox/paths.ts';
import {
  classifyWorkspaceRoot,
  sanitizeAdditionalReadRoots,
} from '../src/adapter/sandbox/path-policy.ts';
import { guardCoordinatorTool } from '../src/adapter/dsh/coordinator-preset.ts';
import {
  loadImagePathsAsAttachments,
  parseExplicitReadPaths,
} from '../src/adapter/dsh/local-agent-inputs.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { coordinatorCommand, prepareCoordinator } from '../src/adapter/engines/agy/runtime/coordinator.ts';
import { registerDelegation } from '../src/adapter/engines/agy/runtime/delegation.ts';
import type { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { authorizeBridgeWorkspace } from '../src/adapter/engines/opencode/workspace.ts';

// Minimal valid 1x1 PNG bytes for offline image_paths guard tests.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function makeTempLayout(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'octopus-home-coord-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fakeHome = join(root, 'home-user');
  const stateDir = join(fakeHome, '.dsh', 'storages', 'octopus');
  const agyRoot = join(stateDir, 'agy-acp');
  const accountA = join(agyRoot, 'accounts', 'acct-a');
  const accountB = join(agyRoot, 'accounts', 'acct-b');
  const codexRoot = join(stateDir, 'codex-accounts');
  const isolatedRoot = join(stateDir, 'isolated-homes');
  const sessionCtx = join(stateDir, 'session-context');
  const worktreeDir = join(stateDir, 'worktrees', 'lar-wt-1');
  const project = join(fakeHome, 'projects', 'app-a');
  const outside = join(root, 'outside-dir');

  for (const dir of [
    join(accountA, '.gemini', 'antigravity-cli'),
    join(accountB, '.gemini', 'antigravity-cli'),
    join(codexRoot, 'cx-1'),
    join(isolatedRoot, 'codex'),
    join(sessionCtx, 'sess-current'),
    join(sessionCtx, 'sess-other'),
    worktreeDir,
    join(project, 'src'),
    join(fakeHome, '.ssh'),
    join(fakeHome, '.gemini'),
    outside,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  writeFileSync(join(fakeHome, 'notes.txt'), 'hello home\n');
  writeFileSync(join(project, 'README.md'), '# app-a\n');
  writeFileSync(join(project, 'src', 'index.ts'), 'export const ok = true;\n');
  writeFileSync(join(project, '.env.local'), 'LOCAL_SECRET=fake\n', { mode: 0o600 });
  writeFileSync(join(fakeHome, '.ssh', 'id_rsa'), 'FAKE-SSH-KEY\n', { mode: 0o600 });
  writeFileSync(join(fakeHome, '.npmrc'), '//registry/:_authToken=fake\n', { mode: 0o600 });
  writeFileSync(
    join(accountA, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    JSON.stringify({ token: { refresh_token: 'fake-token-a' } }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(accountB, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    JSON.stringify({ token: { refresh_token: 'fake-token-b' } }),
    { mode: 0o600 },
  );
  writeFileSync(join(codexRoot, 'cx-1', 'auth.json'), '{"token":"fake-codex"}\n', { mode: 0o600 });
  writeFileSync(join(sessionCtx, 'sess-current', 'brief.md'), 'current brief\n');
  writeFileSync(join(sessionCtx, 'sess-other', 'brief.md'), 'sibling secret brief\n');
  writeFileSync(join(outside, 'ext.txt'), 'outside\n');

  const opts: ProtectedRootOptions = {
    stateDir,
    hostHome: fakeHome,
    accountHomes: [accountA, accountB],
  };

  return {
    root,
    fakeHome,
    stateDir,
    agyRoot,
    accountA,
    accountB,
    codexRoot,
    isolatedRoot,
    sessionCtx,
    worktreeDir,
    project,
    outside,
    opts,
  };
}

test('classifyWorkspaceRoot distinguishes active protected stores from empty config candidates, avoids grandparent inference, and allows newline POSIX repo names', t => {
  const {
    root,
    fakeHome,
    stateDir,
    agyRoot,
    accountA,
    codexRoot,
    isolatedRoot,
    sessionCtx,
    worktreeDir,
    project,
    opts,
  } = makeTempLayout(t);

  assert.equal(classifyWorkspaceRoot(fakeHome, opts), 'coordination-root');
  assert.equal(classifyWorkspaceRoot(project, opts), 'project');
  assert.equal(classifyWorkspaceRoot(worktreeDir, opts), 'project');

  for (const blocked of [
    agyRoot,
    accountA,
    codexRoot,
    isolatedRoot,
    sessionCtx,
    stateDir,
    join(fakeHome, '.dsh'),
    join(fakeHome, '.ssh'),
  ]) {
    assert.equal(classifyWorkspaceRoot(blocked, opts), 'inside-protected', blocked);
  }
  // Plan B: host CLI user directories (~/.gemini, ~/.codex, ~/.claude) are not classified as protected stores.
  assert.equal(classifyWorkspaceRoot(join(fakeHome, '.gemini'), opts), 'project');

  if (process.platform !== 'win32') {
    assert.equal(classifyWorkspaceRoot('/', opts), 'system-root');
    assert.equal(classifyWorkspaceRoot('/etc', opts), 'system-root');
    assert.equal(classifyWorkspaceRoot(tmpdir(), opts), 'system-root');

    // Legitimate POSIX directory containing a newline remains a valid project root.
    const newlineRepo = join(fakeHome, 'projects', 'repo with\nline break');
    mkdirSync(newlineRepo, { recursive: true });
    assert.equal(classifyWorkspaceRoot(newlineRepo, opts), 'project');
  }

  // Symlink / missing / non-directory -> unverifiable
  const linkProj = join(root, 'link-proj');
  symlinkSync(project, linkProj);
  assert.equal(classifyWorkspaceRoot(linkProj, opts), 'unverifiable');
  assert.equal(classifyWorkspaceRoot(join(root, 'does-not-exist'), opts), 'unverifiable');
  assert.equal(classifyWorkspaceRoot(join(fakeHome, 'notes.txt'), opts), 'unverifiable');

  // Empty configured stateDir inside a project stays a normal project until real sensitive storage exists.
  const normalProj = join(root, 'empty-state-proj');
  const emptyState = join(normalProj, 'state');
  mkdirSync(emptyState, { recursive: true });
  const emptyOpts: ProtectedRootOptions = { stateDir: emptyState, hostHome: fakeHome };
  assert.equal(classifyWorkspaceRoot(normalProj, emptyOpts), 'project');
  assert.equal(classifyWorkspaceRoot(emptyState, emptyOpts), 'inside-protected');

  // Once real credentials/storage populate that stateDir, its ancestor becomes a coordination-root.
  const populatedAgy = join(emptyState, 'agy-acp');
  mkdirSync(populatedAgy, { recursive: true });
  writeFileSync(join(populatedAgy, 'accounts.json'), '{"accounts":[]}\n');
  assert.equal(classifyWorkspaceRoot(normalProj, emptyOpts), 'coordination-root');

  // Custom non-hidden agyStorageDir with active content marks its ancestor as coordination-root.
  const customContainer = join(root, 'custom-workspace-parent');
  const customState = join(customContainer, 'octopus-data');
  const customAgy = join(customContainer, 'agy-custom-store');
  const customSubProject = join(customContainer, 'service-a');
  mkdirSync(customState, { recursive: true });
  mkdirSync(customAgy, { recursive: true });
  mkdirSync(customSubProject, { recursive: true });
  writeFileSync(join(customAgy, 'accounts.json'), '{"accounts":[]}\n');

  const customOpts: ProtectedRootOptions = {
    stateDir: customState,
    agyStorageDir: customAgy,
    hostHome: fakeHome,
  };
  assert.equal(classifyWorkspaceRoot(customContainer, customOpts), 'coordination-root');
  assert.equal(classifyWorkspaceRoot(customState, customOpts), 'inside-protected');
  assert.equal(classifyWorkspaceRoot(customAgy, customOpts), 'inside-protected');
  assert.equal(classifyWorkspaceRoot(customSubProject, customOpts), 'project');

  // Never infer a grandparent directory of an arbitrary /x/accounts/<id> path as a protected container.
  const arbitraryRoot = join(root, 'arbitrary-parent');
  const arbitraryAccount = join(arbitraryRoot, 'accounts', 'user-1');
  const siblingProject = join(arbitraryRoot, 'real-project');
  mkdirSync(arbitraryAccount, { recursive: true });
  mkdirSync(siblingProject, { recursive: true });
  const arbitraryOpts: ProtectedRootOptions = {
    stateDir,
    hostHome: fakeHome,
    accountHomes: [arbitraryAccount],
  };
  assert.equal(classifyWorkspaceRoot(arbitraryAccount, arbitraryOpts), 'inside-protected');
  assert.equal(classifyWorkspaceRoot(join(arbitraryRoot, 'accounts'), arbitraryOpts), 'coordination-root');
  assert.equal(classifyWorkspaceRoot(siblingProject, arbitraryOpts), 'project');
});

test('coordinator tool guard restricts broad-root/plan-mode shell via ctx.get(workingDirectory) while delegating file read/search to host DSH tools', t => {
  const { fakeHome, project, outside, opts } = makeTempLayout(t);

  const nonHiddenParent = join(fakeHome, 'team-data');
  const customStateDir = join(nonHiddenParent, 'octopus-state');
  const customAgyDir = join(customStateDir, 'agy-acp');
  mkdirSync(customAgyDir, { recursive: true });
  writeFileSync(join(customAgyDir, 'accounts.json'), '{"accounts":[]}\n');

  const extendedOpts: ProtectedRootOptions = {
    ...opts,
    stateDir: customStateDir,
    agyStorageDir: customAgyDir,
  };

  let currentCwd = fakeHome;
  let planActive = false;
  const agent = {
    id: 'root-1',
    ctx: {} as Context,
    session: { id: 'root-1', header: { cwd: fakeHome, agentPreset: COORDINATOR_PRESET } },
  } as unknown as Agent;

  // Intentionally throw on direct `ctx.workingDirectory` property access (simulating Cordis strict inject
  // without plugin injection wrapper) to verify coordinator-preset reads it via `ctx.get('workingDirectory')`.
  const wdService = { get: () => currentCwd, host: () => undefined };
  const ctx = {
    agents: { get: (id: string) => (id === 'root-1' ? agent : undefined) },
    get workingDirectory(): never {
      throw new Error('cannot get property "workingDirectory" without inject');
    },
    get(key: string) {
      if (key === 'workingDirectory') return wdService;
      if (key === 'octopusProtectedRoots') return () => extendedOpts;
      if (key === 'agentPresets') {
        return {
          composedPreset: () => COORDINATOR_PRESET,
          presetForSession: () => COORDINATOR_PRESET,
          serviceFor: () => ({ get: () => ({ active: planActive, pending: false }) }),
        };
      }
      return undefined;
    },
  } as unknown as Context;

  const call = (name: string, args: Record<string, unknown>) =>
    guardCoordinatorTool(ctx, { name, arguments: args, agent } as unknown as ToolExecution);

  // Read/search tools pass through to the host DSH tool pipeline without custom coordinator path restrictions.
  assert.equal(call('read', { file_path: 'notes.txt' }), undefined);
  assert.equal(call('read', { file_path: join(outside, 'ext.txt') }), undefined);
  assert.equal(call('present', { files: [{ path: 'projects/app-a/README.md' }] }), undefined);
  assert.equal(call('glob', { path: 'projects/app-a', pattern: '**/*.ts' }), undefined);
  assert.equal(call('grep', { path: 'projects/app-a', pattern: 'ok', include: '*.ts' }), undefined);

  // Broad root still disables unisolated host shell in coordinator mode.
  const bashBlocked = call('bash', { command: 'ls' });
  assert.ok(typeof bashBlocked === 'string' && /local_agent_delegate/.test(bashBlocked));
  const pwshBlocked = call('pwsh', { command: 'Get-ChildItem' });
  assert.ok(typeof pwshBlocked === 'string' && /local_agent_delegate/.test(pwshBlocked));

  // Normal project keeps shell working outside plan mode and blocked inside plan mode.
  currentCwd = project;
  assert.equal(call('bash', { command: 'git status' }), undefined);
  planActive = true;
  assert.match(call('bash', { command: 'git status' }) ?? '', /plan mode/);
});

test('custom agyStorageDir and independent accountHomes cannot be bypassed via read_paths, image_paths, or bwrap masks, while current session-context remains readable', t => {
  const { root, fakeHome, stateDir, sessionCtx, project } = makeTempLayout(t);
  const customAgyStorage = join(root, 'custom-agy-vault');
  const customAcctA = join(customAgyStorage, 'accounts', 'vault-a');
  const customAcctB = join(customAgyStorage, 'accounts', 'vault-b');
  const externalAcctC = join(root, 'host-profile-c');
  const externalAcctD = join(root, 'host-profile-d');
  for (const dir of [
    join(customAcctA, '.gemini', 'antigravity-cli'),
    join(customAcctB, '.gemini', 'antigravity-cli'),
    join(externalAcctC, '.gemini', 'antigravity-cli'),
    join(externalAcctD, '.gemini', 'antigravity-cli'),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(customAcctB, '.gemini', 'antigravity-cli', 'token.png'), TINY_PNG);
  writeFileSync(join(externalAcctD, '.gemini', 'antigravity-cli', 'secret.png'), TINY_PNG);

  const fullOpts: ProtectedRootOptions = {
    stateDir,
    agyStorageDir: customAgyStorage,
    hostHome: fakeHome,
    accountHomes: [customAcctA, customAcctB, externalAcctC, externalAcctD],
  };

  // 1) parseExplicitReadPaths rejects custom AGY storage, sibling account, independent account HOME, and ancestor of active credentials.
  for (const forbidden of [customAgyStorage, customAcctB, externalAcctD, root]) {
    assert.throws(() => parseExplicitReadPaths([forbidden], project, fullOpts));
  }

  // 2) loadImagePathsAsAttachments rejects images inside custom AGY storage or independent account HOME.
  assert.throws(() =>
    loadImagePathsAsAttachments([join(customAcctB, '.gemini', 'antigravity-cli', 'token.png')], project, 0, fullOpts),
  );
  assert.throws(() =>
    loadImagePathsAsAttachments([join(externalAcctD, '.gemini', 'antigravity-cli', 'secret.png')], project, 0, fullOpts),
  );

  // 3) sanitizeAdditionalReadRoots rejects custom AGY / independent account roots, but keeps controlled session-context/<id>.
  const currentSessionDir = join(sessionCtx, 'sess-current');
  const sanitized = sanitizeAdditionalReadRoots(
    [customAcctB, externalAcctD, currentSessionDir],
    project,
    80,
    fullOpts,
  );
  assert.deepEqual(sanitized, [currentSessionDir]);

  // 4) buildDelegatedBwrapMaskArgs refuses overlapping additionalReadRoots with custom AGY storage or inactive account HOME.
  assert.throws(() =>
    buildDelegatedBwrapMaskArgs({
      workspaceRoot: project,
      mode: 'read-only',
      stateDir,
      agyStorageDir: customAgyStorage,
      hostHome: fakeHome,
      activeAccountHome: customAcctA,
      accountHomes: [customAcctA, customAcctB, externalAcctC, externalAcctD],
      additionalReadRoots: [customAcctB],
      maskWorkspaceEnv: false,
    }),
  );
  assert.throws(() =>
    buildDelegatedBwrapMaskArgs({
      workspaceRoot: project,
      mode: 'read-only',
      stateDir,
      agyStorageDir: customAgyStorage,
      hostHome: fakeHome,
      activeAccountHome: externalAcctC,
      accountHomes: [customAcctA, customAcctB, externalAcctC, externalAcctD],
      additionalReadRoots: [externalAcctD],
      maskWorkspaceEnv: false,
    }),
  );

  // 5) Delegated masks hide all other independent accountHomes while keeping activeAccountHome and current session-context mount.
  const delegatedArgs = buildDelegatedBwrapMaskArgs({
    workspaceRoot: fakeHome,
    mode: 'read-only',
    stateDir,
    agyStorageDir: customAgyStorage,
    hostHome: fakeHome,
    activeAccountHome: externalAcctC,
    accountHomes: [customAcctA, customAcctB, externalAcctC, externalAcctD],
    additionalReadRoots: [currentSessionDir],
    maskWorkspaceEnv: false,
  });
  assert.ok(delegatedArgs.includes(customAgyStorage));
  assert.ok(delegatedArgs.includes(externalAcctD));
  assert.ok(!delegatedArgs.includes(externalAcctC), 'activeAccountHome must stay accessible to its own child');
  const tmpfsIdx = delegatedArgs.indexOf(sessionCtx);
  assert.ok(tmpfsIdx > 0 && delegatedArgs[tmpfsIdx - 1] === '--tmpfs');
  const roIdx = delegatedArgs.indexOf(currentSessionDir);
  assert.ok(roIdx > tmpfsIdx && delegatedArgs[roIdx - 1] === '--ro-bind');

  // 6) Coordinator masks hide every known accountHome (including active) and fail closed on non-ENOENT stat errors.
  const privateRoot = mkdtempSync(join(tmpdir(), 'octopus-coord-priv-'));
  t.after(() => rmSync(privateRoot, { recursive: true, force: true }));
  const coordArgs = buildCoordinatorBwrapMaskArgs({
    stateDir,
    agyStorageDir: customAgyStorage,
    hostHome: fakeHome,
    accountHome: externalAcctC,
    accountHomes: [customAcctA, customAcctB, externalAcctC, externalAcctD],
    executablePath: process.execPath,
    privateRoot,
  });
  for (const hidden of [customAgyStorage, externalAcctC, externalAcctD, sessionCtx]) {
    const idx = coordArgs.indexOf(hidden);
    assert.ok(idx > 0 && coordArgs[idx - 1] === '--tmpfs', `expected coordinator mask for ${hidden}`);
  }

  const origRealpath = fs.realpathSync.native;
  const mockRealpath = t.mock.method(fs.realpathSync, 'native', (p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p) === externalAcctD) {
      const err = new Error('permission denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    }
    return (origRealpath as (path: fs.PathLike, ...args: unknown[]) => string)(p, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { mockRealpath.mock.restore(); syncBuiltinESMExports(); });
  assert.throws(() =>
    buildCoordinatorBwrapMaskArgs({
      stateDir,
      agyStorageDir: customAgyStorage,
      hostHome: fakeHome,
      accountHome: externalAcctC,
      accountHomes: [externalAcctC, externalAcctD],
      executablePath: process.execPath,
      privateRoot,
    }),
    /Cannot (?:inspect|resolve) protected storage path/,
  );
});

test('delegation preflight preserves normal project cwd traversal, rejects broad/unscoped/escaping targets with Chinese guidance, and keeps worktree MCP bridge authorized via repoRoot', async t => {
  const { fakeHome, stateDir, worktreeDir, project, outside, opts } = makeTempLayout(t);
  const subApp = join(project, 'app');
  mkdirSync(subApp, { recursive: true });

  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  let sessionCwd = fakeHome;
  const owner = {
    id: 'main-root',
    ctx,
    session: { id: 'main-root', header: { cwd: fakeHome, agentPreset: COORDINATOR_PRESET } },
  } as unknown as Agent;

  const sampleTool = defineTool({
    name: 'sample_read_tool',
    description: 'Sample shared tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'ok',
  });

  ctx.provide('workingDirectory' as never, {
    get: () => sessionCwd,
    host: () => undefined,
  } as never);
  ctx.provide('agents' as never, {
    get: (id: string) => (id === 'main-root' ? owner : undefined),
    list: () => [owner],
  } as never);
  ctx.provide('sandboxPolicy' as never, {
    resolve: () => ({ sessionId: 'main-root', mode: 'workspace-write', workspaceRoot: sessionCwd }),
  } as never);
  ctx.provide('tools' as never, {
    getAll: () => [sampleTool],
    get: (name: string) => (name === sampleTool.name ? sampleTool : undefined),
    execute: async () => ({ results: [{ result: { isError: false, output: 'ok' } }] }),
  } as never);
  ctx.provide('octopusProtectedRoots', () => opts);

  const localCfg = {
    ...createDefaultLocalAgentsConfig(),
    hostCapabilities: {
      ...createDefaultHostCapabilitiesConfig(),
      skills: false,
      mnemonReadOnly: false,
      readOnlyHelpers: false,
      allowedTools: [sampleTool.name],
    },
  };
  const routingCfg = createDefaultRoutingConfig();
  routingCfg.localAgents = localCfg;

  const tools = new LocalAgentTools(
    ctx,
    {
      config: () => routingCfg,
      root: a => a === owner,
      mode: () => 'coordinator',
    },
    {
      stateDir,
      protectedRoots: () => opts,
    },
  );
  t.after(() => tools.stopMaintenanceTimers());

  const checkParent = (boundary: 'read-only' | 'worktree', target: string) =>
    (tools as unknown as { checkParent(o: Agent, b: 'read-only' | 'worktree', w: string): void })
      .checkParent(owner, boundary, target);
  const checkWorkspace = (cwd: string, requireExisting = false) =>
    (tools as unknown as { checkWorkspace(c: string, r?: boolean): void }).checkWorkspace(cwd, requireExisting);

  // Broad root itself triggers the Chinese subproject guidance (not the Codex English error).
  assert.throws(() => checkParent('read-only', fakeHome), /请显式指定安全的子项目目录/);
  assert.throws(() => checkParent('read-only', outside), /不支持指向外部路径/);
  const escapeLink = join(fakeHome, 'link-out');
  symlinkSync(outside, escapeLink);
  assert.throws(() => checkParent('read-only', escapeLink), /软链接/);
  assert.throws(() => checkParent('read-only', join(fakeHome, '.ssh')), /受保护/);
  assert.throws(() => checkParent('read-only', join(fakeHome, '.dsh')), /受保护/);
  assert.throws(() => checkWorkspace(join(project, 'missing-dir'), true), /不存在或无法校验/);

  // Explicit physical safe subproject passes preflight.
  checkParent('read-only', project);

  // HOME worktree MCP bridge revalidates parent authority against `repoRoot` (`project`)
  // instead of failing on the `.dsh/.../worktrees/...` hidden checkout path.
  const openTurnBridge = (tools as unknown as {
    openTurnBridge(
      executor: 'codex',
      owner: Agent,
      localCfg: ReturnType<typeof createDefaultLocalAgentsConfig>,
      cwd: string,
      readOnlyRun: boolean,
      explicitReadPaths: readonly string[] | undefined,
      approvalPolicy: undefined,
      requiresMcpBridge: boolean,
      originatingStep: undefined,
      sessionContextDir: undefined,
      parentWorkspace: string,
    ): Promise<{ bridge?: { listedToolsCount: number; dispose(): Promise<void> } }>;
  }).openTurnBridge.bind(tools);

  const opened = await openTurnBridge(
    'codex',
    owner,
    localCfg,
    worktreeDir,
    false,
    undefined,
    undefined,
    true,
    undefined,
    undefined,
    project,
  );
  assert.ok(opened.bridge && opened.bridge.listedToolsCount > 0, 'worktree MCP bridge must stay authorized via repoRoot');
  await opened.bridge.dispose();

  // Handoff worktree bridge also forwards transferredWorktree.repoRoot for parent revalidation;
  // omitting repoRoot (falling back to `.dsh/.../worktrees/...`) or passing an external path revokes access.
  const handoffHost = (tools as unknown as { handoffQueueHost(): HandoffQueueHost }).handoffQueueHost();
  const handoffValid = await handoffHost.withTurnCapabilityBridge(
    'codex',
    owner,
    localCfg,
    worktreeDir,
    false,
    undefined,
    async bridge => bridge?.toolNames?.length ?? 0,
    undefined,
    project,
  );
  assert.ok(handoffValid > 0, 'handoff worktree MCP bridge must stay authorized when repoRoot is forwarded');
  const handoffMissingRepo = await handoffHost.withTurnCapabilityBridge(
    'codex',
    owner,
    localCfg,
    worktreeDir,
    false,
    undefined,
    async bridge => bridge?.toolNames?.length ?? 0,
    undefined,
    undefined,
  );
  assert.equal(handoffMissingRepo, 0);
  const handoffExternalRepo = await handoffHost.withTurnCapabilityBridge(
    'codex',
    owner,
    localCfg,
    worktreeDir,
    false,
    undefined,
    async bridge => bridge?.toolNames?.length ?? 0,
    undefined,
    outside,
  );
  assert.equal(handoffExternalRepo, 0);

  // Standard / normal project retains relative `src/../app` resolution via checkParent.
  sessionCwd = project;
  checkParent('read-only', join(project, 'src', '..', 'app'));
});

test('OpenCode native login prepareLogin accepts safe physical subproject under broad parent and revokes on parent cwd change', async t => {
  const { fakeHome, stateDir, project, outside, opts } = makeTempLayout(t);
  const escapeLink = join(fakeHome, 'link-out');
  symlinkSync(outside, escapeLink);

  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  let sessionCwd = fakeHome;
  const owner = {
    id: 'main-root',
    ctx,
    session: { id: 'main-root', header: { cwd: fakeHome, agentPreset: COORDINATOR_PRESET } },
  } as unknown as Agent;

  ctx.provide('workingDirectory' as never, {
    get: () => sessionCwd,
    host: () => undefined,
  } as never);
  ctx.provide('agents' as never, {
    get: (id: string) => (id === 'main-root' ? owner : undefined),
    list: () => [owner],
  } as never);
  ctx.provide('sandboxPolicy' as never, {
    resolve: () => ({ sessionId: 'main-root', mode: 'workspace-write', workspaceRoot: sessionCwd }),
  } as never);
  ctx.provide('octopusProtectedRoots', () => opts);

  const tools = new LocalAgentTools(
    ctx,
    {
      config: createDefaultRoutingConfig,
      root: a => a === owner,
      mode: () => 'coordinator',
    },
    {
      stateDir,
      protectedRoots: () => opts,
    },
  );
  t.after(() => tools.stopMaintenanceTimers());

  let recheckFn: (() => void) | undefined;
  // Valid OpenCode native-login model metadata matching src/core/opencode-login.ts (`isNativeLoginModel`).
  const nativeRow = {
    id: 'anthropic/claude-sonnet-4',
    label: 'Claude Sonnet 4',
    efforts: [],
    openCode: { origin: 'native' as const, anonymous: false, price: 'unknown' as const },
  };
  const fakeAdapter = {
    nativeLogin: {
      authorizeWorkspace: authorizeBridgeWorkspace,
      createIntent: (_row: unknown, _auto: boolean, workspace: { path: string }, check: () => void) => {
        recheckFn = check;
        return { workspace, check };
      },
    },
  };
  t.mock.method(tools.adapterRegistry, 'get', () => fakeAdapter as never);

  const prepareLogin = (cwd: string) =>
    (tools as unknown as {
      prepareLogin(
        owner: Agent,
        cwd: string,
        status: { id: string; models: unknown[] },
        model: string,
        automatic: boolean,
        policy: () => void,
        options?: unknown,
      ): Promise<unknown>;
    }).prepareLogin(owner, cwd, { id: 'opencode', models: [nativeRow] }, nativeRow.id, false, () => {}, {});

  await prepareLogin(project);
  assert.ok(recheckFn);
  recheckFn!();

  // Mutating parent session cwd invalidates the login intent recheck.
  sessionCwd = outside;
  assert.throws(() => recheckFn!());
  sessionCwd = fakeHome;

  // Passing broad root itself, outside path, or symlink escape is rejected.
  await assert.rejects(() => prepareLogin(fakeHome));
  await assert.rejects(() => prepareLogin(outside));
  await assert.rejects(() => prepareLogin(escapeLink));
});

test('AGY read-only delegation narrows broad parent to safe physical subproject and revokes on parent workspace-root/change', async t => {
  const { fakeHome, project, outside, opts } = makeTempLayout(t);
  const escapeLink = join(fakeHome, 'link-out');
  symlinkSync(outside, escapeLink);

  const agyCtx = new Context();
  t.after(() => agyCtx.fiber.dispose());
  const children = new Map<string, Agent>();
  const agyParent = {
    id: 'agy-parent',
    session: { id: 'agy-parent', header: { cwd: fakeHome, delegationDepth: 0 } },
  } as unknown as Agent;
  const sessionCwds = new Map<string, string>([['agy-parent', fakeHome]]);
  agyCtx.provide('octopusProtectedRoots', () => opts);
  agyCtx.provide('workingDirectory' as never, {
    get: (s: { id: string }) => sessionCwds.get(s.id),
  } as never);
  agyCtx.provide('agents' as never, {
    get: (id: string) => (id === 'agy-parent' ? agyParent : children.get(id)),
    create: async ({ sessionId, meta, setup }: {
      sessionId: string;
      meta: { cwd: string; parentSession: string; origin: string; delegationDepth: number };
      setup: (childCtx: { tools: { restrict(): void } }, child: Agent) => { commit?: () => void };
    }) => {
      sessionCwds.set(sessionId, meta.cwd);
      const child = {
        id: sessionId,
        session: {
          id: sessionId,
          header: { cwd: meta.cwd, parentSession: meta.parentSession, origin: meta.origin, delegationDepth: meta.delegationDepth },
          append() {},
        },
      } as unknown as Agent;
      children.set(sessionId, child);
      const hook = setup({ tools: { restrict() {} } }, child);
      hook?.commit?.();
      return {
        agent: child,
        async dispose() {
          children.delete(sessionId);
          sessionCwds.delete(sessionId);
        },
      };
    },
  } as never);

  let observedChildCwd: string | undefined;
  let revokeDuringRun = false;
  let observedAbort = false;
  const fakePool = {
    policy: (id: string) => ({
      sessionId: id,
      workspaceRoot: sessionCwds.get(id) ?? fakeHome,
      mode: 'read-only' as const,
      preset: 'read-only',
      approval: 'never' as const,
    }),
    runDelegatedPrompt: async (
      _accountId: string,
      _model: string,
      _prompt: string,
      authority: () => { workspaceRoot: string },
      _parentPolicy: () => unknown,
      childSignal: AbortSignal,
    ) => {
      if (revokeDuringRun) {
        agyCtx.emit('session/event' as never, agyParent.session, { type: 'workspace-root/change' });
        observedAbort = childSignal.aborted;
        childSignal.throwIfAborted();
      }
      observedChildCwd = authority().workspaceRoot;
      return { accountId: 'acct-a', model: 'm', cwd: observedChildCwd, text: 'ok', acpSessionId: 'acp-1' };
    },
  } as unknown as AcpSessionPool;

  const { runReadOnly } = registerDelegation(agyCtx, fakePool);
  const receipt = await runReadOnly({
    parent: agyParent,
    accountId: 'acct-a',
    model: 'm',
    cwd: project,
    prompt: 'inspect app-a',
    signal: new AbortController().signal,
  });
  assert.equal(receipt.text, 'ok');
  assert.equal(observedChildCwd, project);

  for (const badCwd of [fakeHome, outside, escapeLink, join(fakeHome, '.ssh')]) {
    await assert.rejects(
      runReadOnly({
        parent: agyParent,
        accountId: 'acct-a',
        model: 'm',
        cwd: badCwd,
        prompt: 'nope',
        signal: new AbortController().signal,
      }),
    );
  }

  revokeDuringRun = true;
  await assert.rejects(
    runReadOnly({
      parent: agyParent,
      accountId: 'acct-a',
      model: 'm',
      cwd: project,
      prompt: 'revoke me',
      signal: new AbortController().signal,
    }),
  );
  assert.equal(observedAbort, true);
});

test('worktree creation prevents HOME dotfiles escalation and nested storage while allowing independent subproject and newline git repos', async t => {
  const { fakeHome, stateDir, project, opts } = makeTempLayout(t);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  // Initialize a dotfiles repo at fakeHome and try creating a worktree from an un-gitted subdir.
  const plainSubdir = join(fakeHome, 'plain-folder');
  mkdirSync(plainSubdir, { recursive: true });
  git(fakeHome, 'init', '-q');
  git(fakeHome, 'config', 'user.name', 'Test');
  git(fakeHome, 'config', 'user.email', 'test@local');
  git(fakeHome, 'add', 'notes.txt');
  git(fakeHome, 'commit', '-qm', 'dotfiles init');

  await assert.rejects(
    createLocalAgentWorktree(plainSubdir, 'wt-dotfiles', {
      worktreeBaseDir: join(stateDir, 'worktrees'),
      protectedRoots: opts,
    }),
    /dotfiles|范围过宽/,
  );

  // Initialize an independent subproject repo inside fakeHome/projects/app-a.
  git(project, 'init', '-q');
  git(project, 'config', 'user.name', 'Test');
  git(project, 'config', 'user.email', 'test@local');
  git(project, 'add', '.');
  git(project, 'commit', '-qm', 'app-a init');

  // Nested worktreeBaseDir inside repoRoot must be refused for all engines.
  await assert.rejects(
    createLocalAgentWorktree(project, 'wt-nested', {
      worktreeBaseDir: join(project, '.nested-worktrees'),
      protectedRoots: opts,
    }),
    /重叠|嵌套/,
  );

  // Independent subproject repo with separate managed worktree storage succeeds.
  const wtInfo = await createLocalAgentWorktree(project, 'wt-ok', {
    worktreeBaseDir: join(stateDir, 'worktrees'),
    protectedRoots: opts,
  });
  assert.equal(wtInfo.repoRoot, project);
  assert.ok(existsSync(join(wtInfo.path, 'README.md')));

  // POSIX git repo path containing a newline also succeeds.
  if (process.platform !== 'win32') {
    const newlineRepo = join(fakeHome, 'projects', 'repo with\nline break');
    mkdirSync(newlineRepo, { recursive: true });
    writeFileSync(join(newlineRepo, 'README.md'), '# newline\n');
    git(newlineRepo, 'init', '-q');
    git(newlineRepo, 'config', 'user.name', 'Test');
    git(newlineRepo, 'config', 'user.email', 'test@local');
    git(newlineRepo, 'add', '.');
    git(newlineRepo, 'commit', '-qm', 'newline init');
    const wtNewline = await createLocalAgentWorktree(newlineRepo, 'wt-newline', {
      worktreeBaseDir: join(stateDir, 'worktrees'),
      protectedRoots: opts,
    });
    assert.equal(wtNewline.repoRoot, newlineRepo);
    assert.ok(existsSync(join(wtNewline.path, 'README.md')));
  }
});

function probeRealBwrap(): { ok: true } | { ok: false; reason: string } {
  if (process.platform !== 'linux') return { ok: false, reason: 'Linux required for real bwrap verification' };
  if (!existsSync('/usr/bin/bwrap')) return { ok: false, reason: '/usr/bin/bwrap not installed' };
  const res = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--', '/usr/bin/true'], {
    encoding: 'utf8',
    timeout: 3000,
  });
  if (res.status === 0) return { ok: true };
  return { ok: false, reason: `bwrap unavailable in current sandbox/kernel: ${(res.stderr || res.error?.message || `exit ${res.status}`).trim()}` };
}

test('real Linux bwrap verifies coordinator hides original protected stores and other independent accountHomes while keeping private read-only auth leaf usable', t => {
  const bwrapCheck = probeRealBwrap();
  if (!bwrapCheck.ok) {
    t.skip(bwrapCheck.reason);
    return;
  }

  const { root, fakeHome, stateDir, agyRoot, accountA, accountB, codexRoot, isolatedRoot, sessionCtx } = makeTempLayout(t);
  const externalAccount = join(root, 'external-acct-c');
  mkdirSync(join(externalAccount, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(externalAccount, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    JSON.stringify({ token: { refresh_token: 'fake-token-c' } }),
    { mode: 0o600 },
  );

  const token = join(accountA, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const cmd = coordinatorCommand(process.execPath);
  const baseArgv = ['/usr/bin/bwrap', '--ro-bind', '/', '/', '--', ...cmd.command];
  const profile: AccountProfileConfig = { id: 'acct-a', homeDir: accountA, source: 'managed' };
  const env = { HOME: accountA, PATH: '/usr/bin:/bin' };

  const stat = fs.lstatSync;
  const mockStat = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof stat>) => {
    const info = stat(...args);
    if (info && ['/', '/usr', '/usr/bin', '/usr/bin/bwrap'].includes(String(args[0]))) Object.assign(info, { uid: 0 });
    return info;
  });
  syncBuiltinESMExports();
  t.after(() => { mockStat.mock.restore(); syncBuiltinESMExports(); });

  const prepared = prepareCoordinator(cmd, baseArgv, fakeHome, profile, env, {
    stateDir,
    hostHome: fakeHome,
    accountHomes: [accountA, accountB, externalAccount],
  });
  t.after(() => prepared.cleanup());

  const sepIdx = prepared.argv.indexOf('--');
  assert.ok(sepIdx > 0);
  const bwrapPrefix = prepared.argv.slice(1, sepIdx);
  const probeScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    const hiddenDirs = JSON.parse(process.argv[1]);
    const results = { hidden: {}, npmrc: null, privateToken: null, privateReadOnly: false };
    for (const dir of hiddenDirs) {
      let entries = null;
      let writeErr = null;
      try { entries = fs.readdirSync(dir); } catch (e) { entries = e.code; }
      try { fs.writeFileSync(path.join(dir, 'probe'), 'x'); } catch (e) { writeErr = e.code; }
      results.hidden[dir] = { entries, writeErr };
    }
    results.npmrc = fs.readFileSync(process.argv[2], 'utf8');
    const privateTokenPath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    results.privateToken = fs.readFileSync(privateTokenPath, 'utf8');
    try { fs.writeFileSync(privateTokenPath, 'tamper'); } catch (e) { results.privateReadOnly = e.code === 'EROFS' || e.code === 'EACCES'; }
    process.stdout.write(JSON.stringify(results));
  `;

  const hiddenDirs = [
    agyRoot,
    accountA,
    accountB,
    externalAccount,
    codexRoot,
    isolatedRoot,
    sessionCtx,
    join(fakeHome, '.ssh'),
  ];
  const run = spawnSync(
    prepared.argv[0]!,
    [...bwrapPrefix, '--', process.execPath, '-e', probeScript, JSON.stringify(hiddenDirs), join(fakeHome, '.npmrc')],
    { env: prepared.env, encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(run.status, 0, `bwrap probe failed: ${run.stderr}`);
  const output = JSON.parse(run.stdout) as {
    hidden: Record<string, { entries: string[] | string; writeErr: string | null }>;
    npmrc: string;
    privateToken: string;
    privateReadOnly: boolean;
  };

  for (const dir of hiddenDirs) {
    const entry = output.hidden[dir]!;
    assert.ok(
      (Array.isArray(entry.entries) && entry.entries.length === 0) || entry.entries === 'ENOENT',
      `expected ${dir} hidden inside bwrap, got ${JSON.stringify(entry)}`,
    );
    assert.ok(
      entry.writeErr === 'EROFS' || entry.writeErr === 'ENOENT' || entry.writeErr === 'EACCES',
      `expected ${dir} non-writable inside bwrap, got ${JSON.stringify(entry)}`,
    );
  }
  assert.equal(output.npmrc, '');
  assert.equal(output.privateToken, JSON.stringify({ token: { refresh_token: 'fake-token-a' } }));
  assert.equal(output.privateReadOnly, true);
  assert.ok(existsSync(token));
});

test('LocalAgentTools forwards parent danger-full-access as hostFullAccess and allows Plan B ~/.codex read_paths across modes', async t => {
  const { fakeHome, stateDir, codexRoot, project, opts } = makeTempLayout(t);
  const hostCodexSessions = join(fakeHome, '.codex', 'sessions');
  mkdirSync(hostCodexSessions, { recursive: true });
  writeFileSync(join(hostCodexSessions, 'week.jsonl'), '{"ok":true}\n');
  const hostSsh = join(fakeHome, '.ssh');

  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  let sandboxMode: 'workspace-write' | 'danger-full-access' = 'workspace-write';
  let currentPreset = 'workspace-write';
  const owner = {
    id: 'main-root',
    ctx,
    session: { id: 'main-root', header: { cwd: project, agentPreset: COORDINATOR_PRESET } },
  } as unknown as Agent;

  ctx.provide('workingDirectory' as never, {
    get: () => project,
    host: () => undefined,
  } as never);
  ctx.provide('agents' as never, {
    get: (id: string) => (id === 'main-root' ? owner : undefined),
    list: () => [owner],
  } as never);
  ctx.provide('sandboxPolicy' as never, {
    resolve: () => ({ sessionId: 'main-root', mode: sandboxMode, workspaceRoot: project }),
  } as never);
  ctx.provide('permissionPresets' as never, {
    current: () => currentPreset,
  } as never);
  ctx.provide('octopusProtectedRoots', () => opts);

  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = {
    ...createDefaultLocalAgentsConfig(),
    agents: {
      ...createDefaultLocalAgentsConfig().agents,
      codex: { enabled: true, command: process.execPath },
      agy: { enabled: true, command: process.execPath },
      opencode: { enabled: false },
    },
  };
  const captured: Array<{ agent: string; hostFullAccess?: boolean; additionalReadRoots?: readonly string[]; allowWrite: boolean }> = [];
  const adapterRegistry = new AgentAdapterRegistry([
    {
      manifest: BUILTIN_AGENT_MANIFESTS.codex,
      requiresExecutable: true,
      probe: async () => ({ id: 'codex', label: 'Codex', enabled: true, available: true, signedIn: true, command: process.execPath, models: [], probedAt: Date.now() }),
      executeTurn: async () => ({ response: 'done', durationMs: 1, threadId: 't-1' }),
    },
    {
      manifest: { ...BUILTIN_AGENT_MANIFESTS.agy, supportsAdditionalReadRoots: true },
      requiresExecutable: true,
      probe: async () => ({ id: 'agy', label: 'Antigravity', enabled: true, available: true, signedIn: true, command: process.execPath, models: [], probedAt: Date.now() }),
      executeTurn: async () => ({ response: 'done', durationMs: 1, threadId: 't-2' }),
    },
  ]);
  const tools = new LocalAgentTools(
    ctx,
    {
      config: () => cfg,
      root: a => a === owner,
      mode: () => 'standard',
    },
    {
      stateDir,
      adapterRegistry,
      protectedRoots: () => opts,
      runner: async req => {
        captured.push({
          agent: req.agent,
          hostFullAccess: req.hostFullAccess,
          additionalReadRoots: req.additionalReadRoots,
          allowWrite: req.allowWrite,
        });
        return { response: 'done', durationMs: 1, threadId: 't-1' };
      },
    },
  );
  t.after(() => tools.dispose());

  // Stub discovery so the offline test dispatches directly to the fake runner.
  t.mock.method(tools.discovery, 'probeAll', async () => [
    {
      id: 'codex',
      label: 'Codex',
      enabled: true,
      available: true,
      signedIn: true,
      command: process.execPath,
      models: [{ id: 'gpt-5', label: 'gpt-5', cliModel: 'gpt-5', efforts: ['medium'] }],
      probedAt: Date.now(),
    },
    {
      id: 'agy',
      label: 'Antigravity',
      enabled: true,
      available: true,
      signedIn: true,
      command: process.execPath,
      models: [{ id: 'gemini-3-pro', label: 'gemini-3-pro', cliModel: 'gemini-3-pro', efforts: ['medium'] }],
      probedAt: Date.now(),
    },
  ]);

  let callSeq = 0;
  const start = (agent: 'codex' | 'agy', readPaths?: string[]) =>
    (tools as unknown as {
      startPreparedTurn: (...args: unknown[]) => Promise<unknown>;
    }).startPreparedTurn(
      'standard',
      {
        category: 'quick',
        prompt: 'read codex sessions',
        description: 'Read codex sessions',
        worktree: false,
        writeMode: 'read-only',
        agent,
        model: agent === 'codex' ? 'gpt-5' : 'gemini-3-pro',
        ...(readPaths ? { readPaths } : {}),
      },
      owner,
      `call-${++callSeq}`,
      false,
      new AbortController().signal,
    );

  // 1) Restricted mode (workspace-write): Plan B allows ~/.codex/sessions in read_paths, blocks ~/.ssh and codex-accounts,
  // and keeps hostFullAccess unset.
  await start('agy', [hostCodexSessions]);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.hostFullAccess, undefined);
  assert.equal(captured[0]!.allowWrite, false);
  assert.ok(captured[0]!.additionalReadRoots?.includes(hostCodexSessions));
  await assert.rejects(() => start('agy', [hostSsh]), /protected/);
  await assert.rejects(() => start('agy', [codexRoot]), /protected/);

  // 2) Auto mode (DSH `auto` preset sets sandboxMode = 'danger-full-access', preset = 'auto'):
  // MUST NOT treat child agents as hostFullAccess; ~/.ssh stays blocked while normal work runs confined.
  sandboxMode = 'danger-full-access';
  currentPreset = 'auto';
  await assert.rejects(() => start('agy', [hostSsh]), /protected/);
  await start('codex');
  assert.equal(captured.length, 2);
  assert.equal(captured[1]!.hostFullAccess, undefined);

  // 3) Explicit full-access mode (`danger-full-access` preset): forwards hostFullAccess: true to both AGY (with host read_paths)
  // and Codex (without read_paths), preserves read-only write boundary, and still blocks Octopus internal codex-accounts store.
  currentPreset = 'danger-full-access';
  await start('agy', [hostSsh]);
  await start('codex');
  assert.equal(captured.length, 4);
  assert.equal(captured[2]!.hostFullAccess, true);
  assert.equal(captured[2]!.allowWrite, false);
  assert.ok(captured[2]!.additionalReadRoots?.includes(hostSsh));
  assert.equal(captured[3]!.agent, 'codex');
  assert.equal(captured[3]!.hostFullAccess, true);
  assert.equal(captured[3]!.allowWrite, false);
  await assert.rejects(() => start('agy', [codexRoot]), /protected/);
});
