import { nativeDatabaseBytes } from '../engines/opencode/native-state.ts';
import { withDirectWorkspace } from '../dsh/opencode-direct-workspace.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { assertNativePublicationSettled, nativeJournalPath, withNativeWorkspace } from '../dsh/opencode-native-worktree.ts';
import { BUILTIN_AGENT_MANIFESTS, projectProbeStatus } from '../../core/agent-adapter.ts';
import { sessionDirectory, sessionLease } from '../engines/opencode/session-state.ts';
import { forkSession } from '../engines/opencode/fork.ts';
import { constants, lstatSync, realpathSync, renameSync, statSync } from 'node:fs';
import { lstat, mkdtemp, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveLocalAgentCommand } from './cli.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from './types.ts';
import { isProtectedExternalReadPath } from '../engines/agy/runtime/permission-manager.ts';
import { startOpenCodeProbeBridge } from '../dsh/local-agent-bridge.ts';
import { assertTrustedDirectory, sandboxSession, type SandboxSession } from '../engines/opencode/sandbox.ts';
import { allowedOpenCodeModel, isOpenCodeModelId, OPEN_CODE_VERSION, supportedOpenCodeVersion, openCodeAbort, OpenCodeFailure, openCodeMessage, workspaceGuard,
  hasOpenCodeExplicitTarget, isPaidZenModel, openCodeExplicitTarget, openCodeModelAvailable, openCodeReady, openCodeSupportsMcp,
  type OpenCodeCode } from '../../core/opencode.ts';
import { LOCAL_AGENT_STATUS_TTL_MS, type LocalAgentStatus } from '../../core/local-agents.ts';
import { openCodeInventory, type OpenCodeSelection } from '../engines/opencode/catalog.ts';
import type { OpenCodeAccount, OpenCodeIdentityService } from '../engines/opencode/identities.ts';
import { verifiedImageModel } from '../engines/opencode/image.ts';
import { probeReadOnlyShell } from '../engines/opencode/read-only-shell.ts';
import { loginSession } from '../engines/opencode/login-session.ts';
import { loginTurn, type NativeLogin } from '../engines/opencode/native-login.ts';

async function privateDirectory(path: string, create: boolean) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const dir = await lstat(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw new OpenCodeFailure('opencode_sandbox');
}

async function execute(stateDir: string, run: LocalAgentExecutionRequest, signal: AbortSignal, session: typeof sandboxSession,
  selection: OpenCodeSelection, identities?: OpenCodeIdentityService) {
  const accountId = run.accountId;
  if (run.agent !== 'opencode') throw new OpenCodeFailure('opencode_session_mismatch');
  if (accountId !== undefined && (!identities || typeof accountId !== 'string' || !/^oc-[a-f0-9]{32}$/.test(accountId))) throw new OpenCodeFailure('opencode_account');
  const image = run.openCodeImage;
  const native = run.openCodeNative;
  const direct = run.openCodeDirect;
  if (direct && (native || !run.allowWrite || run.inWorktree || !run.checkOpenCodeTurn || accountId !== undefined ||
      image || run.openCodeProposal || run.openCodeFork || run.turnSkill || run.requiresStrictReadOnly || run.requiresImage ||
      run.requiresMcpBridge || run.capabilityBridge || run.fallbackHistoryContext || run.fallbackHistoryPrompt ||
      run.resumeThreadId || run.requireOriginalThread || run.turnIndex !== 1))
    throw new OpenCodeFailure('opencode_denied');
  if (native && (!native.openCodeNative || native.path !== run.cwd || native.status !== 'active' ||
      native.openCodeEdit || !run.allowWrite || !run.inWorktree || !run.checkOpenCodeTurn || accountId !== undefined ||
      image || run.openCodeProposal || run.openCodeFork || run.turnSkill || run.requiresStrictReadOnly ||
      run.requiresMcpBridge || run.capabilityBridge || run.fallbackHistoryContext || run.fallbackHistoryPrompt))
    throw new OpenCodeFailure('opencode_denied');
  if (image || run.requiresImage) {
    if (!verifiedImageModel(run.cliModel)) throw new OpenCodeFailure('opencode_image_model');
    if (!image || !run.requiresImage || !run.checkOpenCodeTurn || run.turnIndex !== 1 || run.allowWrite !== false ||
        accountId !== undefined || run.cliEffort !== undefined || run.turnSkill || run.capabilityBridge || run.requiresMcpBridge ||
        run.resumeThreadId !== undefined || run.requireOriginalThread) throw new OpenCodeFailure('opencode_image_scope');
  } else {
    selection.check();
    if (!isOpenCodeModelId(run.cliModel) && (!accountId || !await identities?.localModel?.(accountId, run.cliModel)))
      throw new OpenCodeFailure('opencode_model');
    if ((run.openCodeProposal || run.openCodeFork) && (!allowedOpenCodeModel(run.cliModel) || accountId !== undefined || run.cliEffort !== undefined))
      throw new OpenCodeFailure('opencode_denied');
  }
  if ((!native && !direct && (run.allowWrite || run.inWorktree)) || run.images?.length ||
      run.fastMode !== undefined || run.additionalReadRoots?.length || (run.approvalPolicy && run.approvalPolicy !== 'auto'))
    throw new OpenCodeFailure('opencode_denied');
  if (run.openCodeProposal && (run.openCodeFork || !run.checkOpenCodeTurn || !run.requiresStrictReadOnly || accountId !== undefined ||
      run.resumeThreadId !== undefined || run.turnSkill || run.capabilityBridge || run.requiresImage))
    throw new OpenCodeFailure('opencode_denied');
  const mcp = run.capabilityBridge?.openCode;
  if ((run.requiresMcpBridge || run.capabilityBridge) && (!run.requiresMcpBridge || !mcp?.context || !mcp.toolNames.length))
    throw new OpenCodeFailure('opencode_denied');
  if (!run.runId || !run.ownerSessionId) throw new OpenCodeFailure('opencode_session_mismatch');
  if (mcp?.context) {
    if (accountId !== undefined || !run.checkOpenCodeTurn) throw new OpenCodeFailure('opencode_denied');
    try { mcp.context.bind(run.cliModel, accountId, run.ownerSessionId, run.cwd, run.checkOpenCodeTurn); }
    catch { throw new OpenCodeFailure('opencode_denied'); }
  }
  const fresh = run.resumeThreadId === undefined;
  if (fresh && (run.requireOriginalThread || (run.turnIndex ?? 1) > 1)) throw new OpenCodeFailure('opencode_session_missing');
  const fork = run.openCodeFork;
  if (fork) {
    if (!fresh || accountId !== undefined || run.requiresMcpBridge || mcp || run.turnSkill || run.requiresImage ||
        run.fallbackHistoryContext || run.fallbackHistoryPrompt || run.turnIndex !== 1 || !run.checkOpenCodeTurn ||
        fork.source.owner !== run.ownerSessionId || fork.source.run === run.runId || fork.source.model !== run.cliModel)
      throw new OpenCodeFailure('opencode_denied');
    fork.claim();
  }
  const start = Date.now();
  signal.throwIfAborted();
  if (image) {
    // No workspace projection, persistent session directory, thread publication or account service.
    const result = await session({ command: run.command, signal, prompt: run.prompt, model: run.cliModel, image,
      checkWorkspace: run.checkOpenCodeTurn!, ...(run.onEvent && { onEvent: run.onEvent }) });
    if (result.version !== OPEN_CODE_VERSION || !result.declared.image || result.resumedVia)
      throw new OpenCodeFailure('opencode_handshake');
    return { response: result.answer, durationMs: Date.now() - start, ...(result.usage && { usage: result.usage }) };
  }
  const workspaceError = (): never => { throw new OpenCodeFailure('opencode_workspace'); };
  const cwd = await realpath(run.cwd).catch(workspaceError);
  if (isProtectedExternalReadPath(cwd, stateDir)) workspaceError();
  const workspace = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(workspaceError);
  let unpublished: string | undefined;
  try {
    if (await realpath('/proc/self/fd/' + workspace.fd) !== cwd) workspaceError();
    const stat = await workspace.stat({ bigint: true });
    if (mcp && (mcp.workspaceIdentity?.path !== cwd || mcp.workspaceIdentity.dev !== stat.dev || mcp.workspaceIdentity?.ino !== stat.ino))
      workspaceError();
    const binding = { run: run.runId, owner: run.ownerSessionId, cwd, dev: String(stat.dev), ino: String(stat.ino),
      ...(accountId !== undefined && { accountId }), ...(native && { native: true as const }) };
    if (fork && (fork.source.cwd !== cwd || fork.source.dev !== binding.dev || fork.source.ino !== binding.ino)) workspaceError();
    if (fresh) await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const root = join(await realpath(stateDir), 'opencode');
    await assertTrustedDirectory(dirname(root), process.getuid!(), (await lstat('/')).uid);
    await privateDirectory(root, fresh);
    const directory = sessionDirectory(root, binding.owner, binding.run);
    if (fresh) {
      // A fresh run must not reuse a database left by an interrupted launch.
      await mkdir(directory, { mode: 0o700 }).catch(error => {
        if (error.code === 'EEXIST') throw new OpenCodeFailure('opencode_session_mismatch');
        throw error;
      });
      if (fork || native || direct) unpublished = directory;
    } else if (!(await lstat(directory).catch(() => undefined))) throw new OpenCodeFailure('opencode_session_mismatch');
    await privateDirectory(directory, false);
    // An OS-backed exclusive lease releases on process death. The CLI only sees db/.
    const { DatabaseSync } = await import('node:sqlite');
    const lease = sessionLease(DatabaseSync, directory);
    try {
      const metadata = join(directory, 'session.json');
      const dataDir = join(directory, accountId === undefined ? 'db' : 'db-' + accountId);
      if (native) assertNativePublicationSettled(native, undefined, directory);
      let stored: typeof binding & { thread: string } | undefined;
      try { stored = JSON.parse(await readFile(metadata, 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new OpenCodeFailure('opencode_session_mismatch');
      }
      if (!fresh && !stored) throw new OpenCodeFailure('opencode_session_missing');
      if (stored) {
        if (!run.resumeThreadId || stored.thread !== run.resumeThreadId ||
            stored.run !== binding.run || stored.owner !== binding.owner || stored.accountId !== accountId || stored.native !== binding.native)
          throw new OpenCodeFailure('opencode_session_mismatch');
        if (stored.cwd !== cwd || stored.dev !== binding.dev || stored.ino !== binding.ino) workspaceError();
      }
      await privateDirectory(dataDir, fresh);
      let boundThread: string | undefined;
      const publish = async (thread: string) => {
        if (fresh) {
          const temp = metadata + '.tmp';
          try {
            await writeFile(temp, JSON.stringify({ ...binding, thread }), { flag: 'wx', mode: 0o600 });
            await rename(temp, metadata);
          } finally { await rm(temp, { force: true }); }
        }
        if (fork) signal.throwIfAborted();
        run.onEvent?.({ kind: 'phase', summary: 'OpenCode session ready', threadId: thread });
      };
      const input: SandboxSession = { command: run.command, workspace, dataDir, signal, prompt: run.prompt, model: run.cliModel, selection,
        ...(run.turnIndex !== undefined && { turnIndex: run.turnIndex }),
        ...(run.cliEffort !== undefined && { effort: run.cliEffort }),
        ...(run.openCodeProposal && { proposal: run.openCodeProposal }),
        ...(run.turnSkill && { turnSkill: run.turnSkill }),
        ...(mcp && { mcp }),
        ...(run.systemInstructions && { instructions: run.systemInstructions }), ...(stored && { thread: stored.thread }),
        ...(run.onEvent && { onEvent: run.onEvent }),
        checkWorkspace() {
          run.checkOpenCodeTurn?.();
          // Revalidate synchronously at submission, after projection and any skill checks.
          try {
            const current = statSync(run.cwd, { bigint: true });
            if (current.dev !== stat.dev || current.ino !== stat.ino || realpathSync.native(run.cwd) !== cwd) workspaceError();
          } catch { workspaceError(); }
        },
        async onSession(thread) {
          signal.throwIfAborted();
          if (boundThread || (stored && thread !== stored.thread)) throw new OpenCodeFailure('opencode_session_mismatch');
          boundThread = thread;
          // A new Zen database exists only after the sandbox commits the checked copy.
          if (!fork && !native && !direct && (!fresh || !accountId)) await publish(thread);
        },
      };
      selection.check();
      const executeWritable = async (path: string, candidateDir = dataDir) => {
        const output = await session({ ...input, dataDir: candidateDir, nativeWorkspace: path, nativeTurn: run.turnIndex ?? 1 });
        if (!boundThread || output.thread !== boundThread) throw new OpenCodeFailure('opencode_session_mismatch');
        return output;
      };
      if (direct) {
        const { result, changed } = await withDirectWorkspace(cwd, directory, dirname(root), signal,
          input.checkWorkspace!, executeWritable, changedFiles => run.onEvent?.({
            kind: 'phase', summary: 'OpenCode direct publication complete', changedFiles,
          }));
        return { changedFiles: changed, response: result.answer, durationMs: Date.now() - start,
          ...(result.usage && { usage: result.usage }) };
      }
      if (native) {
        // Pass the sandbox a disposable DB directory so it cannot commit over
        // the prior native session before file revalidation and publication.
        const candidate = await mkdtemp(join(directory, 'native-db-'));
        const next = join(candidate, 'opencode.db');
        const previous = join(dataDir, 'opencode.db');
        const nextMetadata = join(candidate, 'session.json');
        try {
          if (!fresh) await writeFile(next, await nativeDatabaseBytes(previous), { flag: 'wx', mode: 0o600 });
          const result = await withNativeWorkspace(native, directory, signal, input.checkWorkspace!,
            async path => {
              const output = await executeWritable(path, candidate);
              await nativeDatabaseBytes(next); // Reject a missing or unsafe candidate before writing files.
              if (fresh) await writeFile(nextMetadata, JSON.stringify({ ...binding, thread: output.thread }), { flag: 'wx', mode: 0o600 });
              return output;
            }, {
              candidate,
              commit() {
                signal.throwIfAborted();
                input.checkWorkspace!();
                renameSync(next, previous);
                if (fresh) renameSync(nextMetadata, metadata);
              },
            });
          unpublished = undefined;
          run.onEvent?.({ kind: 'phase', summary: 'OpenCode session ready', threadId: result.thread });
          return { threadId: result.thread, response: result.answer, durationMs: Date.now() - start,
            ...(result.usage && { usage: result.usage }),
            continuationMode: stored ? 'resumed_thread' as const : 'new_thread' as const,
            ...(result.resumedVia && { resumedVia: result.resumedVia }),
            ...(run.systemInstructions && { systemDelivery: 'agents_md' as const }) };
        } finally {
          // An interrupted publication references the staged session, even on turn one.
          // Preserve it on an inconclusive journal check as well.
          let journalPresent = true;
          try { journalPresent = !!lstatSync(nativeJournalPath(native.path), { throwIfNoEntry: false }); }
          finally { if (journalPresent) unpublished = undefined; }
          if (!journalPresent) await rm(candidate, { recursive: true, force: true });
        }
      }
      const result = fork ? await forkSession(root, fork, input, session)
        : accountId === undefined ? await session(input) : await identities!.run(accountId, input);
      signal.throwIfAborted();
      if (!boundThread || result.thread !== boundThread) throw new OpenCodeFailure('opencode_session_mismatch');
      if (fresh && (accountId || fork)) await publish(boundThread);
      unpublished = undefined;
      return { threadId: result.thread, response: result.answer, durationMs: Date.now() - start,
        ...(result.usage && { usage: result.usage }),
        continuationMode: fork ? 'forked_thread' as const : stored ? 'resumed_thread' as const : 'new_thread' as const,
        ...(result.resumedVia && { resumedVia: result.resumedVia }),
        ...(run.systemInstructions && { systemDelivery: 'agents_md' as const }) };
    } finally { lease.close(); }
  } finally {
    try { if (unpublished) await rm(unpublished, { recursive: true, force: true }); }
    finally { await workspace.close(); }
  }
}

// The registered DSH adapter never takes a legacy account service or an
// anonymous execution route. Inventory and submission both require login.
export function signedInOpenCodeAdapter(stateDir: string, login: NativeLogin) {
  return createOpenCodeAdapter(stateDir, sandboxSession, undefined, undefined, login);
}

export function createOpenCodeAdapter(stateDir: string, session = sandboxSession, identities?: OpenCodeIdentityService,
  routingAccounts?: (probedCommand?: string) => Promise<OpenCodeAccount[]>, login?: NativeLogin): AgentAdapter {
  const manifest = { ...BUILTIN_AGENT_MANIFESTS.opencode,
    ...(login && { workspaceOperations: {
      readOnly: ['requiresDirectoryListing', 'requiresWorkspaceSearch'], writable: [],
    } as const }),
    get multiAccount() { return !!identities && !!routingAccounts && (identities.available?.() ?? true); } };
  // Never authorize from a mutable public status or a caller's model metadata.
  // A failed or superseded refresh must not leave a previous selection live.
  let generation = 0;
  let latest: LocalAgentStatus | undefined;
  function select(request: LocalAgentExecutionRequest): OpenCodeSelection {
    const { command, cliModel: model, accountId, cliEffort: effort, allowWrite } = request;
    const sharing = !!(request.turnSkill || request.requiresMcpBridge || request.capabilityBridge);
    const paid = latest?.models.some(row => row.id === model && isPaidZenModel(row)) === true;
    const explicit = paid && accountId !== undefined && hasOpenCodeExplicitTarget(request, accountId, model);
    return { model, ...(accountId !== undefined && { accountId }),
      ...(effort !== undefined && { effort }), ...(explicit && openCodeExplicitTarget(accountId, model)), check() {
      // Old direct callers had no account inventory. The identity service still checks the live binding.
      const legacy = !routingAccounts && allowedOpenCodeModel(model) &&
        (!latest || latest.models.some(row => row.id === model && !('openCode' in row)));
      if (!generation && legacy && !allowWrite && effort === undefined) return;
      if (!latest || latest.command !== command) throw new OpenCodeFailure('opencode_model');
      if (allowWrite && (accountId !== undefined || !latest.models.some(row => row.id === model && row.openCode?.nativeChat)))
        throw new OpenCodeFailure('opencode_denied');
      const age = Date.now() - latest.probedAt;
      if (age < 0 || age >= LOCAL_AGENT_STATUS_TTL_MS ||
          !openCodeModelAvailable(latest, model, legacy ? undefined : accountId, effort))
        throw new OpenCodeFailure('opencode_model');
      if (paid !== latest.models.some(row => row.id === model && isPaidZenModel(row))) throw new OpenCodeFailure('opencode_model');
      if (paid &&
          (!explicit || !hasOpenCodeExplicitTarget(request, accountId, model) ||
            request.allowWrite !== false || request.turnSkill || request.capabilityBridge ||
            request.requiresImage || request.openCodeProposal || request.openCodeFork))
        throw new OpenCodeFailure('opencode_denied');
      if (sharing && !openCodeSupportsMcp(latest, model, accountId, effort))
        throw new OpenCodeFailure('opencode_denied');
    } };
  }
  async function executeLogin(run: LocalAgentExecutionRequest, caller: AbortSignal) {
    const turn = loginTurn(run);
    const native = run.openCodeNative;
    const direct = !!run.openCodeDirect;
    const write = !!native || direct;
    const context = run.capabilityBridge?.openCode;
    if (turn?.shell && (!turn.projection || context || write || run.turnSkill || run.requiresMcpBridge || run.capabilityBridge))
      throw new OpenCodeFailure('opencode_denied');
    if (run.requiresMcpBridge || run.capabilityBridge) {
      if (!run.requiresMcpBridge || !context?.context || !context.openLogin || write || run.openCodeProposal)
        throw new OpenCodeFailure('opencode_denied');
    }
    if (write && (!run.allowWrite || !!run.inWorktree !== !!native || run.requiresStrictReadOnly ||
        run.turnSkill || run.openCodeProposal || (native && (!native.openCodeNative || native.status !== 'active' ||
        native.path !== run.cwd || native.openCodeEdit)) || (direct && native) ||
        (turn?.previous && direct !== !!turn.previous.directFiles)))
      throw new OpenCodeFailure('opencode_denied');
    if (!login || !turn || run.agent !== 'opencode' || !run.runId || !run.ownerSessionId || !run.checkOpenCodeTurn ||
        write !== turn.write || (!write && (run.allowWrite !== false || run.inWorktree)) || run.accountId !== undefined ||
        run.fastMode !== undefined || !!run.openCodeImage !== turn.image || !!run.requiresImage !== turn.image ||
        run.openCodeFork || run.images?.length ||
        run.additionalReadRoots?.length || !!run.turnSkill !== !!turn.skill ||
        turn.proposal !== run.openCodeProposal?.path || (run.openCodeProposal &&
          (!turn.proposal || !run.requiresStrictReadOnly || turn.previous || run.turnSkill || run.turnIndex !== 1)) ||
        !!run.requireOriginalThread !== !!turn.previous || run.fallbackHistoryContext || run.fallbackHistoryPrompt ||
        (run.approvalPolicy && run.approvalPolicy !== 'auto')) throw new OpenCodeFailure('opencode_denied');
    const start = Date.now();
    const { path, dev, ino } = turn.workspace;
    if (context?.context) {
      if (context.workspaceIdentity?.path !== path || context.workspaceIdentity.dev !== dev || context.workspaceIdentity.ino !== ino)
        throw new OpenCodeFailure('opencode_workspace');
      context.context.bind(turn.model, undefined, run.ownerSessionId, path, run.checkOpenCodeTurn);
    }
    const checkWorkspace = (completed = false) => {
      if (!run.openCodeProposal) run.checkOpenCodeTurn!();
      // Probe freshness gates submission. It is not a deadline for a billed turn.
      if (!completed) {
        const age = Date.now() - (latest?.probedAt ?? 0);
        if (!latest || latest.version !== turn.version || latest.command !== run.command ||
            (turn.shell && !latest.verifiedReadOnlyShell) || ((turn.projection || write || context) && !latest.declared?.httpMcp) ||
            (turn.image && !latest.declared?.image) || ((turn.previous || turn.requireLoad) && !latest.declared?.loadSession) ||
            age < 0 || age >= LOCAL_AGENT_STATUS_TTL_MS || latest.models.some(row => row.id === run.cliModel)) throw new OpenCodeFailure('opencode_model');
      }
      const root = native?.repoRoot ?? run.cwd;
      const current = statSync(root, { bigint: true });
      if (current.dev !== dev || current.ino !== ino || realpathSync.native(root) !== path)
        throw new OpenCodeFailure('opencode_workspace');
    };
    checkWorkspace();
    if (isProtectedExternalReadPath(path, stateDir)) throw new OpenCodeFailure('opencode_workspace');
    const workspace = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const st = await workspace.stat({ bigint: true });
      if (st.dev !== dev || st.ino !== ino) throw new OpenCodeFailure('opencode_workspace');
      const selection = login.select(run);
      try {
        await using dataLifetime = new AsyncDisposableStack();
        let verifyData: (() => void) | undefined;
        const signal = AbortSignal.any([caller, selection.signal]);
        const invoke = (checkout?: string) => loginSession({ command: run.command, login: selection, signal, workspace, checkWorkspace,
          retainData(directory, verify) { dataLifetime.use(directory); verifyData = verify; },
          onLiveControl: run.onLiveControl, ...(run.turnIndex !== undefined && { turnIndex: run.turnIndex }),
          ...(turn.projection && !context && { projection: true, shell: turn.shell }),
          ...(run.systemInstructions && { systemInstructions: run.systemInstructions }),
          deferCommit: true,
          ...(run.openCodeImage && {image:run.openCodeImage}), ...(run.cliEffort && {effort:run.cliEffort}),
          ...(checkout && { checkout, direct }), ...(context && {context}), ...(turn.setup && { setup: turn.setup }), ...(run.openCodeProposal && { submitProposal: run.checkOpenCodeTurn }),
          ...(run.turnSkill && { turnSkill: run.turnSkill }), ...(turn.requireLoad && { requireLoad: true }),
          prompt: run.prompt, ...(run.onEvent && { onEvent: run.onEvent }) });
        const verify = () => workspaceGuard('commit', () => {
          signal.throwIfAborted();
          selection.check();
          checkWorkspace(true);
          verifyData?.();
        });
        // Finish async cleanup and re-read the live login immediately before
        // publication. Keep the synchronous checks at every actual mutation.
        const beforeCommit = async () => {
          await workspace.close();
          verify();
          await selection.revalidate(signal, 'commit');
          verify();
        };
        if (write) {
          await mkdir(stateDir, { recursive: true, mode: 0o700 });
          await assertTrustedDirectory(stateDir, process.getuid!(), (await lstat('/')).uid);
        }
        if (direct) {
          const { result, changed, outputs } = await withDirectWorkspace(path, stateDir, stateDir, signal, verify, invoke,
            changedFiles => run.onEvent?.({ kind: 'phase', summary: 'OpenCode direct publication complete', changedFiles }),
            turn.previous?.directFiles, beforeCommit);
          verify();
          if (result.bound) {
            if (result.commitBinding) result.commitBinding(outputs);
            else selection.directPublished?.(outputs);
          }
          return { response: result.answer, changedFiles: changed, durationMs: Date.now() - start, ...(result.usage && { usage: result.usage }),
            ...(result.bound && {threadId: result.thread, continuationMode: turn.previous ? 'resumed_thread' as const : 'new_thread' as const,
              ...(result.resumedVia && {resumedVia:result.resumedVia})}) };
        }
        const result = native ? await withNativeWorkspace(native, stateDir, signal, verify, invoke, undefined, beforeCommit) : await invoke();
        if (!native) await beforeCommit();
        verify();
        if (result.bound) result.commitBinding?.();
        return { response: result.answer, durationMs: Date.now() - start, ...(result.usage && { usage: result.usage }),
          ...(result.bound && { threadId: result.thread, continuationMode: turn.previous ? 'resumed_thread' as const : 'new_thread' as const,
            ...(result.resumedVia && { resumedVia: result.resumedVia }) }) };
      } catch (error) {
        if (error instanceof OpenCodeFailure && (error.code === 'opencode_model' || error.code === 'opencode_auth' ||
            error.code === 'opencode_service' || error.code === 'opencode_data_directory'))
          selection.invalidate();
        throw error;
      } finally { selection.release(); }
    } finally { if (workspace.fd !== -1) await workspace.close(); }
  }
  return { manifest, requiresExecutable: true, requiresParent: true,
    ...(login && { nativeLogin: { project: login.project, load: login.load, forget: login.forget } }),
    async hasRoutingAccount(id, model) {
      if (!identities?.ownsAccount) return false;
      if (model && !isOpenCodeModelId(model)) return identities.localModel?.(id, model) ?? false;
      return identities.ownsAccount(id);
    },
    async probe(entry, options) {
      const current = ++generation;
      // A concurrent native preview is not a revocation. Retain only
      // same-command evidence until the replacement probe settles.
      if (!login || !entry.enabled) latest = undefined;
      const base = { manifest, id: manifest.id, label: manifest.label, enabled: entry.enabled, models: [], probedAt: Date.now(), available: false };
      if (!entry.enabled) return projectProbeStatus(manifest, base);
      const unavailable = (code: OpenCodeCode) => ({ ...base, code, error: openCodeMessage(code) });
      const { command } = resolveLocalAgentCommand('opencode', entry.command);
      if (!command || latest?.command !== command) latest = undefined;
      if (!command) return projectProbeStatus(manifest, { ...unavailable('opencode_missing'), unavailableReason: 'missing-executable' });
      const signal = AbortSignal.timeout(20000);
      try {
        const probeSignal = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
        const inventory = await session({ command, signal: probeSignal, catalogProbe: true });
        const { version, declared } = inventory;
        probeSignal.throwIfAborted();
        if (!supportedOpenCodeVersion(version)) throw new OpenCodeFailure('opencode_handshake');
        // A native login registration uses ACP only to verify the CLI and capabilities.
        // Dispatch rows are populated separately from the authenticated service.
        const rows = !login && identities && routingAccounts ? await routingAccounts(command) : [];
        probeSignal.throwIfAborted();
        const { models, accounts } = login ? { models: [], accounts: [] } : openCodeInventory(inventory, rows, verifiedImageModel);
        const probeStatus: LocalAgentStatus = { ...base, command, version, declared, models, available: true,
          ...(accounts.length && { accounts }) };
        if (login && declared.httpMcp && await probeReadOnlyShell(probeSignal))
          probeStatus.verifiedReadOnlyShell = true;
        probeSignal.throwIfAborted();
        if (current !== generation) throw new OpenCodeFailure('opencode_model');
        if (!openCodeReady(probeStatus)) {
          latest = structuredClone(probeStatus);
          return projectProbeStatus(manifest, { ...probeStatus, available: false, code: 'opencode_model', error: openCodeMessage('opencode_model') });
        }
        if (declared.httpMcp) {
          try {
            const probe = await startOpenCodeProbeBridge();
            try {
              const result = await session({ command, signal: probeSignal, mcp: probe.openCode! });
              if (result.version !== version || !result.mcpReady || probeSignal.aborted) throw new Error('OpenCode MCP probe did not complete discovery');
              probeStatus.verifiedMcpBridge = 'http';
            } finally { await probe.dispose(); }
          } catch { options?.signal?.throwIfAborted(); } // Text execution is independently usable.
        }
        options?.signal?.throwIfAborted();
        if (current !== generation) throw new OpenCodeFailure('opencode_model');
        latest = structuredClone(probeStatus);
        return projectProbeStatus(manifest, probeStatus);
      } catch (err) {
        if (current === generation) latest = undefined;
        options?.signal?.throwIfAborted();
        const code = signal.aborted ? 'opencode_timeout' : err instanceof OpenCodeFailure ? err.code : 'opencode_sandbox';
        return projectProbeStatus(manifest, { ...unavailable(code), command });
      }
    },
    async executeTurn(run) {
      const revocation = new AbortController();
      const signal = AbortSignal.any([run.signal, revocation.signal, AbortSignal.timeout(run.timeoutMs),
        ...(run.openCodeFork ? [run.openCodeFork.signal] : [])]);
      const check = () => {
        if (signal.aborted) return;
        try { run.checkOpenCodeTurn?.(); }
        catch (error) { revocation.abort(error); }
      };
      const watcher = run.openCodeNative || run.openCodeDirect ? setInterval(check, 500) : undefined;
      watcher?.unref();
      try {
        if (watcher) check();
        signal.throwIfAborted();
        if (loginTurn(run)) return await executeLogin(run, signal);
        if (login) throw new OpenCodeFailure('opencode_denied');
        const result = await execute(stateDir, run, signal, session, select(run), identities);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (revocation.signal.aborted && signal.reason === revocation.signal.reason) throw revocation.signal.reason;
        if (signal.aborted) throw openCodeAbort(signal);
        if (error instanceof OpenCodeFailure || ((run.openCodeNative || run.openCodeDirect) && error instanceof PreparationRefused)) throw error;
        if (run.openCodeFork && (error instanceof SyntaxError || (error as NodeJS.ErrnoException)?.code === 'ERR_SQLITE_ERROR'))
          throw new OpenCodeFailure('opencode_session_mismatch');
        if (run.resumeThreadId && (error as NodeJS.ErrnoException)?.code === 'ENOENT')
          throw new OpenCodeFailure('opencode_session_missing');
        throw new OpenCodeFailure('opencode_sandbox');
      } finally { clearInterval(watcher); }
    },
  };
}
