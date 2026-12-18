import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { AgentCapabilityManifest } from '../../core/agent-adapter.ts';
import { sanitizeDiagnosticText } from '../../core/agy-sanitize.ts';
import type { GenericAcpAgentConfig } from '../../core/generic-acp.ts';
import type { LocalAgentModelEntry, LocalAgentStatus } from '../../core/local-agents.ts';
import { AcpClient } from '../acp/client.ts';
import { normalizeDelegatedApproval } from '../acp/delegated-policy.ts';
import type { AcpDialect, AcpDialectLaunch } from '../acp/dialect.ts';
import {
  supportsMcpHttp,
  supportsSessionLoad,
  supportsSessionResume,
  type AcpConfigOption,
  type AcpConfigOptionValue,
  type SessionNewResult,
} from '../acp/protocol.ts';
import { runAcpDelegatedTurn } from '../acp/turn-runner.ts';
import { meetsMinimumVersion } from '../acp/version.ts';
import { isWithinDirectory } from '../sandbox/paths.ts';
import { createAgentConfinement } from '../sandbox/confinement.ts';
import type { AgentConfinement } from '../sandbox/types.ts';
import { envForLocalAgent, resolveLocalAgentCommand } from './cli.ts';
import type { AgentAdapter, LocalAgentExecutionRequest, LocalAgentExecutionResult } from './types.ts';

const ALL_WORKSPACE_OPERATIONS = [
  'requiresShell',
  'requiresDirectoryListing',
  'requiresWorkspaceSearch',
] as const;

const SAFE_BASE_ENV_KEYS = [
  'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'NO_COLOR', 'COLORTERM',
  'USER', 'LOGNAME', 'SHELL', 'HOME',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NIX_SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
] as const;

const SAFE_READ_ONLY_MODES = new Set(['default', 'plan']);

function runtimeStateEnv(spec: GenericAcpAgentConfig, command: string, stateRoot: string): NodeJS.ProcessEnv {
  const cacheDir = join(stateRoot, 'cache');
  const stateDir = join(stateRoot, 'state');
  const isOpenCode = spec.id === 'opencode' || /^opencode(?:\.exe)?$/i.test(basename(command));
  return {
    XDG_CACHE_HOME: cacheDir,
    XDG_STATE_HOME: stateDir,
    TMPDIR: '/tmp',
    ...(isOpenCode
      ? {
          OPENCODE_CLIENT: 'acp',
          OPENCODE_DISABLE_AUTOUPDATE: '1',
          OPENCODE_ENABLE_QUESTION_TOOL: 'false',
          OPENCODE_DB: join(stateDir, 'opencode.db'),
        }
      : {}),
  };
}

export interface GenericAcpAdapterOptions {
  readonly confinement?: AgentConfinement | undefined;
  readonly stateDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly probeTimeoutMs?: number | undefined;
}

interface ObservedCapabilities {
  loadSession: boolean;
  resume: boolean;
  httpMcp: boolean;
  image: boolean;
}

function flattenOptionValues(option: AcpConfigOption | undefined): AcpConfigOptionValue[] {
  if (!option?.options) return [];
  const out: AcpConfigOptionValue[] = [];
  for (const entry of option.options) {
    if ('options' in entry && Array.isArray(entry.options)) {
      out.push(...entry.options);
    } else if ('value' in entry && typeof entry.value === 'string') {
      out.push(entry);
    }
  }
  return out;
}

function findConfigOption(options: readonly AcpConfigOption[] | undefined, key: string): AcpConfigOption | undefined {
  return options?.find(opt => opt.id === key || opt.category === key);
}

export function extractAcpModels(
  session: Pick<SessionNewResult, 'models' | 'configOptions'> | undefined,
  fallbackModel?: string,
): LocalAgentModelEntry[] {
  const thoughtOpt = findConfigOption(session?.configOptions, 'thought_level');
  const efforts = flattenOptionValues(thoughtOpt).map(v => v.value).filter(Boolean);
  const defaultEffort = thoughtOpt?.currentValue || undefined;

  const modelOpt = findConfigOption(session?.configOptions, 'model');
  const optValues = flattenOptionValues(modelOpt);
  if (optValues.length > 0) {
    const currentId = modelOpt?.currentValue;
    return optValues.map(item => ({
      id: item.value,
      label: item.name || item.value,
      cliModel: item.value,
      efforts: [...efforts],
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(currentId && item.value === currentId ? { isDefault: true } : {}),
    }));
  }

  const available = session?.models?.availableModels ?? [];
  if (available.length > 0) {
    const currentId = session?.models?.currentModelId;
    return available.map(item => ({
      id: item.modelId,
      label: item.name || item.modelId,
      cliModel: item.modelId,
      efforts: [...efforts],
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(currentId && item.modelId === currentId ? { isDefault: true } : {}),
    }));
  }

  const id = fallbackModel?.trim() || 'default';
  return [{
    id,
    label: id,
    cliModel: id,
    efforts: [],
    isDefault: true,
  }];
}

export function buildGenericAcpEnv(
  spec: GenericAcpAgentConfig,
  command: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    if (baseEnv[key] !== undefined) filtered[key] = baseEnv[key];
  }
  for (const key of spec.envAllowlist ?? []) {
    if (baseEnv[key] !== undefined) filtered[key] = baseEnv[key];
  }
  const withBin = envForLocalAgent(spec.id, command, filtered);
  return { ...withBin, ...extraEnv };
}

/**
 * Config-driven Generic ACP v1 adapter built on the shared 3-layer foundation:
 * Layer 1 (`AgentConfinement`), Layer 2 (`runAcpDelegatedTurn`), Layer 3 (`decideDelegatedPermission`).
 */
export function createGenericAcpAdapter(
  spec: GenericAcpAgentConfig,
  adapterOptions: GenericAcpAdapterOptions = {},
): AgentAdapter {
  const confinement = adapterOptions.confinement ?? createAgentConfinement({
    ...(adapterOptions.stateDir ? { stateDir: adapterOptions.stateDir } : {}),
  });
  const baseEnv = adapterOptions.env ?? process.env;
  const probeTimeoutMs = adapterOptions.probeTimeoutMs ?? 15_000;
  let observed: ObservedCapabilities | undefined;

  const buildManifest = (): AgentCapabilityManifest => {
    const confined = confinement.canConfine();
    const allowHttpMcp = spec.mcpBridge !== 'none';
    return {
      id: spec.id,
      label: spec.label,
      atlasProvider: spec.atlasProvider ?? 'acp',
      multiAccount: false,
      quotaGranularity: 'none',
      defaultEnabled: false,
      routingParticipation: 'explicit',
      executionBoundary: 'confined',
      ...(allowHttpMcp ? { mcpBridgeVerification: 'http-handshake' as const, mcpBridgeScope: 'full' as const } : {}),
      supportsStrictReadOnly: confined,
      supportsWorktreeConfinement: confined,
      supportsNativeResume: observed ? (observed.loadSession || observed.resume) : true,
      supportsLiveSteer: false,
      supportsImageAttachments: observed ? observed.image : false,
      supportsAdditionalReadRoots: confined,
      supportsMcpBridge: allowHttpMcp ? ['http'] : [],
      workspaceOperations: confined
        ? { readOnly: ALL_WORKSPACE_OPERATIONS, writable: ALL_WORKSPACE_OPERATIONS }
        : { readOnly: [], writable: [] },
    };
  };

  const resolveCommand = (override?: string) => resolveLocalAgentCommand(spec.id, override?.trim() || spec.command, baseEnv);

  return {
    get manifest() {
      return buildManifest();
    },
    requiresExecutable: true,

    async probe(entry, options): Promise<LocalAgentStatus> {
      const signal = options?.signal ?? new AbortController().signal;
      signal.throwIfAborted();
      const manifest = buildManifest();
      const base: LocalAgentStatus = {
        manifest,
        id: spec.id,
        label: spec.label,
        enabled: entry.enabled,
        models: [],
        probedAt: Date.now(),
        available: false,
      };
      if (!entry.enabled) return base;

      const { command, error } = resolveCommand(entry.command);
      if (!command) {
        return {
          ...base,
          unavailableReason: 'missing-executable',
          error: error ?? `${spec.label} executable not found`,
        };
      }
      if (!confinement.canConfine()) {
        return {
          ...base,
          command,
          error: `${spec.label} requires OS sandbox confinement (Linux bwrap or host sandbox).`,
        };
      }

      const temp = await mkdtemp(join(tmpdir(), `octo-acp-probe-${spec.id}-`));
      const probeWorkspace = join(temp, 'ws');
      const probeState = join(temp, 'state');
      let client: AcpClient | undefined;
      const onAbort = () => client?.dispose();
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        await mkdir(probeWorkspace, { recursive: true });
        await mkdir(join(probeState, 'cache'), { recursive: true, mode: 0o700 });
        await mkdir(join(probeState, 'state'), { recursive: true, mode: 0o700 });
        const confined = await confinement.prepare(
          [command, ...spec.args],
          {
            sessionId: `acp-probe-${spec.id}`,
            mode: 'read-only',
            workspaceRoot: probeWorkspace,
            engineWritableRoots: [probeState],
            executablePath: command,
            ...(adapterOptions.stateDir ? { stateDir: adapterOptions.stateDir } : {}),
          },
          signal,
        );
        const [bin, ...argv] = confined.argv;
        if (!bin) throw new Error(`${spec.label} sandbox launch command is empty`);

        client = new AcpClient({
          bin,
          args: argv,
          cwd: confined.cwd,
          label: spec.id,
          env: buildGenericAcpEnv(spec, command, baseEnv, runtimeStateEnv(spec, command, probeState)),
          defaultTimeoutMs: probeTimeoutMs,
          clientInfo: { name: 'octopus', version: '3' },
        });
        client.start();

        const init = await client.initialize();
        signal.throwIfAborted();
        if (init.protocolVersion !== 1) {
          throw new Error(`${spec.label} reported unsupported ACP protocol version ${String(init.protocolVersion)}`);
        }
        const version = init.agentInfo?.version;
        if (spec.minimumVersion && !meetsMinimumVersion(version, spec.minimumVersion)) {
          throw new Error(`${spec.label} version ${version ?? 'unknown'} is below minimum ${spec.minimumVersion}`);
        }

        const httpMcp = supportsMcpHttp(init);
        observed = {
          loadSession: supportsSessionLoad(init),
          resume: supportsSessionResume(init),
          httpMcp,
          image: init.agentCapabilities?.promptCapabilities?.image === true,
        };

        // defaultModel can fill a missing catalog, never a failed session/new.
        let sessionInfo: SessionNewResult;
        try {
          sessionInfo = await client.sessionNew({ cwd: confined.cwd, mcpServers: [] });
          if (typeof sessionInfo?.sessionId !== 'string' || !sessionInfo.sessionId.trim())
            throw new Error('ACP session/new did not return a sessionId');
        } catch (err) {
          signal.throwIfAborted();
          const msg = err instanceof Error ? err.message : String(err);
          const signedOut = /\b(?:auth(?:entication)?|log.?in|sign.?in|unauthorized|401|api.?key|credentials?)\b/i.test(msg);
          return {
            ...base,
            manifest: buildManifest(),
            command,
            ...(version ? { version } : {}),
            ...(signedOut ? { signedIn: false, unavailableReason: 'signed-out' as const } : {}),
            error: sanitizeDiagnosticText(msg, 240),
          };
        }
        signal.throwIfAborted();

        const models = extractAcpModels(sessionInfo, spec.defaultModel).map(m => ({
          ...m,
          ...(observed?.image ? { imageInput: true } : {}),
        }));
        const verifiedMcpBridge = spec.mcpBridge !== 'none' && httpMcp ? 'http' as const : undefined;

        return {
          ...base,
          manifest: buildManifest(),
          command,
          available: models.length > 0,
          models,
          ...(version ? { version } : {}),
          ...(verifiedMcpBridge ? { verifiedMcpBridge } : {}),
        };
      } catch (err) {
        signal.throwIfAborted();
        return {
          ...base,
          manifest: buildManifest(),
          command,
          error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 240),
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        client?.dispose();
        await rm(temp, { recursive: true, force: true }).catch(() => {});
      }
    },

    async executeTurn(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult> {
      request.signal.throwIfAborted();
      if (!confinement.canConfine()) {
        throw new Error(`${spec.label} requires OS sandbox confinement`);
      }
      const resolved = request.command?.trim()
        ? resolveLocalAgentCommand(spec.id, request.command, baseEnv)
        : resolveCommand();
      if (!resolved.command) {
        throw new Error(resolved.error ?? `${spec.label} executable not found`);
      }
      const command = resolved.command;
      const realCwd = await realpath(request.cwd).catch(() => request.cwd);
      const mode = request.allowWrite ? 'workspace-write' : 'read-only';
      const approvalMode = normalizeDelegatedApproval(request.approvalPolicy);

      const dialect: AcpDialect = {
        id: spec.id,
        ...(spec.minimumVersion ? { minimumVersion: spec.minimumVersion } : {}),
        clientInfo: { name: 'octopus', version: '3' },

        verifyHandshake(init) {
          if (request.requiresMcpBridge && (!request.capabilityBridge || spec.mcpBridge === 'none' || !supportsMcpHttp(init)))
            throw new Error(`${spec.label} cannot provide the required HTTP MCP bridge`);
          if ((request.requiresImage || request.images?.length) && init.agentCapabilities?.promptCapabilities?.image !== true)
            throw new Error(`${spec.label} does not support image input in this session`);
        },

        async buildLaunch(input): Promise<AcpDialectLaunch> {
          // Managed worktrees are siblings of acp-agents under stateDir. Keep
          // the session database across turns without ever putting it in the checkout.
          const base = adapterOptions.stateDir?.trim();
          let runTemp: string | undefined;
          let runState: string;
          if (base && !isWithinDirectory(base, realCwd)) {
            const container = join(resolve(base), 'acp-agents');
            if (isWithinDirectory(realCwd, container)) {
              throw new Error('ACP workspace overlaps private session storage');
            }
            runState = join(container, spec.id);
            for (const path of [container, runState]) {
              await mkdir(path, { recursive: true, mode: 0o700 });
              if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe ACP session storage');
            }
          } else {
            runTemp = await mkdtemp(join(tmpdir(), `octo-acp-run-${spec.id}-`));
            runState = join(runTemp, 'state');
          }
          for (const name of ['cache', 'state']) {
            const path = join(runState, name);
            await mkdir(path, { recursive: true, mode: 0o700 });
            if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe ACP session storage');
          }
          return {
            command: [command, ...spec.args],
            env: buildGenericAcpEnv(spec, command, baseEnv, runtimeStateEnv(spec, command, runState)),
            confinement: {
              sessionId: request.runId ?? `acp-${spec.id}`,
              mode: input.mode,
              workspaceRoot: realCwd,
              engineWritableRoots: [runState],
              ...(!runTemp && { activeAccountHome: runState }),
              ...(input.additionalReadRoots?.length ? { additionalReadRoots: input.additionalReadRoots } : {}),
              ...(input.hostFullAccess ? { hostFullAccess: true } : {}),
              executablePath: command,
              ...(adapterOptions.stateDir ? { stateDir: adapterOptions.stateDir } : {}),
              gitWritePolicy: 'safe-commit',
            },
            cleanup: async () => {
              if (runTemp) {
                await rm(runTemp, { recursive: true, force: true }).catch(() => {});
              }
            },
          };
        },

        async configureSession(client, sessionId, session, input) {
          let options = session.configOptions ?? [];
          if (input.mode === 'read-only') {
            const modeOpt = findConfigOption(options, 'mode');
            const currentMode = modeOpt?.currentValue ?? session.modes?.currentModeId ?? '';
            if (currentMode && !SAFE_READ_ONLY_MODES.has(currentMode)) {
              const vals = flattenOptionValues(modeOpt).map(v => v.value);
              const target = vals.includes('default') ? 'default' : vals.includes('plan') ? 'plan' : undefined;
              if (target) {
                const updated = await client.sessionSetConfigOption({
                  sessionId,
                  configId: modeOpt?.id ?? 'mode',
                  value: target,
                });
                if (updated.configOptions) options = updated.configOptions;
              }
            }
          }
          const modelOpt = findConfigOption(options, 'model');
          if (modelOpt && input.model && modelOpt.currentValue !== input.model) {
            const supported = flattenOptionValues(modelOpt).some(v => v.value === input.model);
            if (!supported) throw new Error(`${spec.label} no longer advertises model ${input.model}`);
            const updated = await client.sessionSetConfigOption({
              sessionId,
              configId: modelOpt.id,
              value: input.model,
            });
            if (updated.configOptions) options = updated.configOptions;
            if (findConfigOption(options, 'model')?.currentValue !== input.model) {
              throw new Error(`${spec.label} did not confirm model ${input.model}`);
            }
          } else if (!modelOpt && session.models && input.model && input.model !== session.models.currentModelId) {
            if (!session.models.availableModels.some(entry => entry.modelId === input.model)) {
              throw new Error(`${spec.label} no longer advertises model ${input.model}`);
            }
            await client.sessionSetModel({ sessionId, modelId: input.model });
          } else if (!modelOpt && !session.models && input.model && input.model !== (spec.defaultModel?.trim() || 'default')) {
            throw new Error(`${spec.label} no longer advertises model ${input.model}`);
          }
          const thoughtOpt = findConfigOption(options, 'thought_level');
          if (input.effort && thoughtOpt?.currentValue !== input.effort) {
            if (!thoughtOpt || !flattenOptionValues(thoughtOpt).some(v => v.value === input.effort))
              throw new Error(`${spec.label} no longer advertises effort ${input.effort}`);
            const updated = await client.sessionSetConfigOption({
              sessionId,
              configId: thoughtOpt.id,
              value: input.effort,
            });
            if (findConfigOption(updated.configOptions, 'thought_level')?.currentValue !== input.effort) {
              throw new Error(`${spec.label} did not confirm effort ${input.effort}`);
            }
          }
        },
      };

      const prompt = request.systemInstructions
        ? `${request.systemInstructions}\n\n${request.prompt}`
        : request.prompt;

      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]);
      const bridge = request.capabilityBridge;
      const result = await runAcpDelegatedTurn(dialect, confinement, {
        cwd: realCwd,
        prompt,
        ...(request.images?.length ? { images: request.images } : {}),
        model: request.cliModel,
        ...(request.cliEffort ? { effort: request.cliEffort } : {}),
        mode,
        approvalMode,
        ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
        ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
        timeoutMs: request.timeoutMs,
        signal,
        ...(request.additionalReadRoots?.length ? { additionalReadRoots: request.additionalReadRoots } : {}),
        ...(request.hostFullAccess ? { hostFullAccess: true } : {}),
        ...(bridge ? { bridgeServerName: bridge.serverName, bridgeTools: bridge.toolNames } : {}),
        ...(bridge && spec.mcpBridge !== 'none'
          ? { mcpServers: (supportsHttp: boolean) => (supportsHttp ? [bridge.toAcpMcpServer({ preferHttp: true })] : []) }
          : {}),
        ...(request.onEvent ? { onEvent: request.onEvent } : {}),
        onLiveControl: control => {
          if (!request.onLiveControl) return;
          request.onLiveControl(control ? { steer: async () => false, interrupt: control.interrupt } : undefined);
        },
      });

      return {
        response: result.response,
        durationMs: result.durationMs,
        threadId: result.threadId,
        continuationMode: request.resumeThreadId ? 'resumed_thread' : 'new_thread',
        ...(result.resumedVia ? { resumedVia: result.resumedVia } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.policyDenials ? { policyDenials: result.policyDenials } : {}),
        ...(result.pendingQuestion ? { pendingQuestion: result.pendingQuestion } : {}),
      };
    },
  };
}
