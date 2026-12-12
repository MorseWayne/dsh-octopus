import { BUILTIN_AGENT_MANIFESTS, projectProbeStatus } from '../../core/agent-adapter.ts';
import { createHash } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveLocalAgentCommand } from './cli.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from './types.ts';
import { isProtectedExternalReadPath } from '../engines/agy/runtime/permission-manager.ts';
import { startOpenCodeProbeBridge } from '../dsh/local-agent-bridge.ts';
import { assertTrustedDirectory, sandboxSession, type SandboxSession } from '../engines/opencode/sandbox.ts';
import { allowedOpenCodeModel, OPEN_CODE_VERSION, openCodeAbort, OpenCodeFailure, openCodeMessage, type OpenCodeCode } from '../../core/opencode.ts';
import type { OpenCodeAccount, OpenCodeIdentityService } from '../engines/opencode/identities.ts';

async function privateDirectory(path: string, create: boolean) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const dir = await lstat(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw new OpenCodeFailure('opencode_sandbox');
}

async function execute(stateDir: string, run: LocalAgentExecutionRequest, signal: AbortSignal, session: typeof sandboxSession, identities?: OpenCodeIdentityService) {
  const accountId = run.accountId;
  if (run.agent !== 'opencode') throw new OpenCodeFailure('opencode_session_mismatch');
  if (accountId !== undefined && (!identities || typeof accountId !== 'string' || !/^oc-[a-f0-9]{32}$/.test(accountId))) throw new OpenCodeFailure('opencode_account');
  if (!allowedOpenCodeModel(run.cliModel)) throw new OpenCodeFailure('opencode_model');
  if (run.allowWrite || run.inWorktree || run.images?.length ||
      run.cliEffort || run.fastMode !== undefined || run.additionalReadRoots?.length || (run.approvalPolicy && run.approvalPolicy !== 'auto'))
    throw new OpenCodeFailure('opencode_denied');
  const mcp = run.capabilityBridge?.openCode;
  if ((run.requiresMcpBridge || run.capabilityBridge) && (!run.requiresMcpBridge || !mcp?.toolNames.length))
    throw new OpenCodeFailure('opencode_denied');
  if (!run.runId || !run.ownerSessionId) throw new OpenCodeFailure('opencode_session_mismatch');
  const fresh = run.resumeThreadId === undefined;
  if (fresh && (run.requireOriginalThread || (run.turnIndex ?? 1) > 1)) throw new OpenCodeFailure('opencode_session_missing');
  const start = Date.now();
  signal.throwIfAborted();
  const workspaceError = (): never => { throw new OpenCodeFailure('opencode_workspace'); };
  const cwd = await realpath(run.cwd).catch(workspaceError);
  if (isProtectedExternalReadPath(cwd, stateDir)) workspaceError();
  const workspace = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(workspaceError);
  try {
    if (await realpath('/proc/self/fd/' + workspace.fd) !== cwd) workspaceError();
    const stat = await workspace.stat({ bigint: true });
    if (mcp && (mcp.workspaceIdentity?.path !== cwd || mcp.workspaceIdentity.dev !== stat.dev || mcp.workspaceIdentity?.ino !== stat.ino))
      workspaceError();
    const binding = { run: run.runId, owner: run.ownerSessionId, cwd, dev: String(stat.dev), ino: String(stat.ino),
      ...(accountId !== undefined && { accountId }) };
    const key = createHash('sha256').update(JSON.stringify([binding.owner, binding.run])).digest('hex');
    if (fresh) await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const root = join(await realpath(stateDir), 'opencode');
    await assertTrustedDirectory(dirname(root), process.getuid!(), (await lstat('/')).uid);
    await privateDirectory(root, fresh);
    const directory = join(root, key);
    if (fresh) {
      // A fresh run must not reuse a database left by an interrupted launch.
      await mkdir(directory, { mode: 0o700 }).catch(error => {
        if (error.code === 'EEXIST') throw new OpenCodeFailure('opencode_session_mismatch');
        throw error;
      });
    } else if (!(await lstat(directory).catch(() => undefined))) throw new OpenCodeFailure('opencode_session_mismatch');
    await privateDirectory(directory, false);
    // An OS-backed exclusive lease releases on process death. The CLI only sees db/.
    const { DatabaseSync } = await import('node:sqlite');
    const lease = new DatabaseSync(join(directory, 'lease.sqlite'));
    try {
      try { lease.exec('BEGIN IMMEDIATE'); }
      catch (error) {
        if ((error as { errcode?: number }).errcode === 5) throw new OpenCodeFailure('opencode_busy');
        throw error;
      }
      const metadata = join(directory, 'session.json');
      const dataDir = join(directory, accountId === undefined ? 'db' : 'db-' + accountId);
      let stored: typeof binding & { thread: string } | undefined;
      try { stored = JSON.parse(await readFile(metadata, 'utf8')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new OpenCodeFailure('opencode_session_mismatch');
      }
      if (!fresh && !stored) throw new OpenCodeFailure('opencode_session_missing');
      if (stored) {
        if (!run.resumeThreadId || stored.thread !== run.resumeThreadId ||
            stored.run !== binding.run || stored.owner !== binding.owner || stored.accountId !== accountId)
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
        run.onEvent?.({ kind: 'phase', summary: 'OpenCode session ready', threadId: thread });
      };
      const input: SandboxSession = { command: run.command, workspace, dataDir, signal, prompt: run.prompt, model: run.cliModel,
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
          if (!fresh || !accountId) await publish(thread);
        },
      };
      const result = accountId === undefined ? await session(input) : await identities!.run(accountId, input);
      signal.throwIfAborted();
      if (!boundThread || result.thread !== boundThread) throw new OpenCodeFailure('opencode_session_mismatch');
      if (fresh && accountId) await publish(boundThread);
      return { threadId: result.thread, response: result.answer, durationMs: Date.now() - start,
        ...(result.usage && { usage: result.usage }),
        continuationMode: stored ? 'resumed_thread' as const : 'new_thread' as const,
        ...(result.resumedVia && { resumedVia: result.resumedVia }),
        ...(run.systemInstructions && { systemDelivery: 'agents_md' as const }) };
    } finally { lease.close(); }
  } finally { await workspace.close(); }
}

export function createOpenCodeAdapter(stateDir: string, session = sandboxSession, identities?: OpenCodeIdentityService,
  routingAccounts?: (probedCommand?: string) => Promise<OpenCodeAccount[]>): AgentAdapter {
  const manifest = { ...BUILTIN_AGENT_MANIFESTS.opencode, multiAccount: !!identities && !!routingAccounts };
  return { manifest, requiresExecutable: true, requiresParent: true,
    async hasRoutingAccount(id, model) {
      if (!identities?.ownsAccount || (model && !allowedOpenCodeModel(model))) return false;
      return identities.ownsAccount(id);
    },
    async probe(entry, options) {
      const base = { manifest, id: manifest.id, label: manifest.label, enabled: entry.enabled, models: [], probedAt: Date.now(), available: false };
      if (!entry.enabled) return projectProbeStatus(manifest, base);
      const unavailable = (code: OpenCodeCode) => ({ ...base, code, error: openCodeMessage(code) });
      const { command } = resolveLocalAgentCommand('opencode', entry.command);
      if (!command) return projectProbeStatus(manifest, { ...unavailable('opencode_missing'), unavailableReason: 'missing-executable' });
      const signal = AbortSignal.timeout(20000);
      try {
        const probeSignal = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
        const { version, declared, models: observed } = await session({ command, signal: probeSignal });
        probeSignal.throwIfAborted();
        if (version !== OPEN_CODE_VERSION) throw new OpenCodeFailure('opencode_handshake');
        const models = observed.filter(m => allowedOpenCodeModel(m.id));
        if (!models.length) return projectProbeStatus(manifest, { ...unavailable('opencode_model'), command, version, declared });
        // Named identities inherit only the anonymous catalog and its observed capabilities.
        const rows = identities && routingAccounts ? await routingAccounts(command) : [];
        probeSignal.throwIfAborted();
        const catalog = models.map(m => m.id);
        const accounts = rows.filter(a => a.enabled).map(({ accountId, label }) => ({
          accountId, label, explicitOnly: true as const, models: catalog, modelsComplete: true, quotaState: 'unknown' as const,
        }));
        const probeStatus = { ...base, command, version, declared, models, available: true,
          ...(accounts.length && { accounts }) };
        if (declared.httpMcp) {
          try {
            const probe = await startOpenCodeProbeBridge();
            try {
              const result = await session({ command, signal: probeSignal, mcp: probe.openCode! });
              if (result.version !== OPEN_CODE_VERSION || !result.mcpReady || probeSignal.aborted) throw new Error('OpenCode MCP probe did not complete discovery');
              return projectProbeStatus(manifest, { ...probeStatus, verifiedMcpBridge: 'http' });
            } finally { await probe.dispose(); }
          } catch { options?.signal?.throwIfAborted(); } // Text execution is independently usable.
        }
        return projectProbeStatus(manifest, probeStatus);
      } catch (err) {
        options?.signal?.throwIfAborted();
        const code = signal.aborted ? 'opencode_timeout' : err instanceof OpenCodeFailure ? err.code : 'opencode_sandbox';
        return projectProbeStatus(manifest, { ...unavailable(code), command });
      }
    },
    async executeTurn(run) {
      const signal = AbortSignal.any([run.signal, AbortSignal.timeout(run.timeoutMs)]);
      try {
        const result = await execute(stateDir, run, signal, session, identities);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (signal.aborted) throw openCodeAbort(signal);
        if (error instanceof OpenCodeFailure) throw error;
        if (run.resumeThreadId && (error as NodeJS.ErrnoException)?.code === 'ENOENT')
          throw new OpenCodeFailure('opencode_session_missing');
        throw new OpenCodeFailure('opencode_sandbox');
      }
    },
  };
}
