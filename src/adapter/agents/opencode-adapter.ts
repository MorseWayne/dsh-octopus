import { deleteOpenCodeSession } from '../engines/opencode/delete-session.ts';
import { realpath } from 'node:fs/promises';
import { BUILTIN_AGENT_MANIFESTS } from '../../core/agent-adapter.ts';
import { DEFAULT_NATIVE_STORAGE, type LocalAgentStatus, type NativeStorage } from '../../core/local-agents.ts';
import {
  openCodeAbort,
  OpenCodeFailure,
  openCodeMessage,
  supportedOpenCodeVersion,
  type OpenCodeCode,
} from '../../core/opencode.ts';
import { runAcpDelegatedTurn } from '../acp/turn-runner.ts';
import {
  createOpenCodeAuthCooldown,
  readConfiguredOpenCodeDefaultModel,
  type OpenCodeAuthCooldown,
} from '../engines/opencode/auth-cooldown.ts';
import { prepareOpenCodeConfigHome } from '../engines/opencode/host-config.ts';
import { createOpenCodeDialect, mapOpenCodeError, probeOpenCodeAcp } from '../engines/opencode/dialect.ts';
import { loginIntent, loginPreviewCurrent, loginTurn, type NativeLogin } from '../engines/opencode/native-login.ts';
import { authorizeBridgeWorkspace } from '../engines/opencode/workspace.ts';
import { createAgentConfinement } from '../sandbox/confinement.ts';
import type { AgentConfinement } from '../sandbox/types.ts';
import { resolveLocalAgentCommand } from './cli.ts';
import type { AgentAdapter, LocalAgentExecutionRequest, LocalAgentExecutionResult } from './types.ts';

const ALL_WORKSPACE_OPERATIONS = [
  'requiresShell',
  'requiresDirectoryListing',
  'requiresWorkspaceSearch',
] as const;

export interface OpenCodeAdapterOptions {
  readonly checkIsolated?: (() => void) | undefined;
  readonly inheritHostConfig?: (() => boolean) | undefined;
  readonly confinement?: AgentConfinement | undefined;
  readonly login?: NativeLogin | undefined;
  readonly authCooldown?: OpenCodeAuthCooldown | undefined;
  readonly defaultModel?: string | undefined;
}

/**
 * Registered DSH OpenCode adapter built on the unified Layer 1 (`AgentConfinement`),
 * Layer 2 (`runAcpDelegatedTurn`), and Layer 3 (`decideDelegatedPermission`) foundation.
 */
export function signedInOpenCodeAdapter(
  stateDir: string,
  login: NativeLogin,
  confinement?: AgentConfinement,
  checkIsolated?: () => void,
  inheritHostConfig?: () => boolean,
  authCooldown?: OpenCodeAuthCooldown,
): AgentAdapter {
  return createOpenCodeAdapter(stateDir, { confinement, login, checkIsolated, inheritHostConfig, authCooldown });
}

export function createOpenCodeAdapter(
  stateDir: string,
  adapterOptions: OpenCodeAdapterOptions = {},
): AgentAdapter {
  const confinement = adapterOptions.confinement ?? createAgentConfinement({ stateDir });
  const login = adapterOptions.login;
  const cooldown = {
    shared: adapterOptions.authCooldown ?? createOpenCodeAuthCooldown(),
    isolated: adapterOptions.authCooldown ?? createOpenCodeAuthCooldown(),
  };
  const defaults: Record<NativeStorage, string | undefined> = {
    shared: adapterOptions.defaultModel,
    isolated: adapterOptions.defaultModel,
  };

  const applyModelPreferences = (status: LocalAgentStatus, mode: NativeStorage): LocalAgentStatus => {
    if (!status.models.length) return status;
    const now = Date.now();
    // Preserve exact row object references so WeakMap login leases remain valid.
    const exhaustion = cooldown[mode].allModelsCooledDown(status.models, now);
    if (exhaustion.exhausted) {
      return {
        ...status,
        quota: {
          status: 'exhausted',
          windows: [],
          probedAt: now,
          ...(exhaustion.resetsAt !== undefined ? { resetsAt: exhaustion.resetsAt } : {}),
        },
      };
    }
    const filtered = cooldown[mode].filterHealthyModels(status.models, now);
    return filtered.length === status.models.length ? status : { ...status, models: filtered };
  };

  const buildManifest = () => {
    const confined = confinement.canConfine();
    return {
      ...BUILTIN_AGENT_MANIFESTS.opencode,
      executionBoundary: 'confined' as const,
      supportsStrictReadOnly: confined,
      supportsWorktreeConfinement: confined,
      supportsNativeResume: true,
      supportsImageAttachments: true,
      supportsAdditionalReadRoots: true,
      supportsMcpBridge: ['http'] as const,
      workspaceOperations: confined
        ? { readOnly: ALL_WORKSPACE_OPERATIONS, writable: ALL_WORKSPACE_OPERATIONS }
        : { readOnly: [] as const, writable: [] as const },
    };
  };

  return {
    get manifest() {
      return buildManifest();
    },
    requiresExecutable: true,
    requiresParent: Boolean(login),
    ...(login && {
      nativeLogin: {
        project: (base, mode = DEFAULT_NATIVE_STORAGE) => applyModelPreferences(login.project(base, defaults[mode], mode), mode),
        load: login.load,
        forget: login.forget,
        previewCurrent: loginPreviewCurrent,
        authorizeWorkspace: authorizeBridgeWorkspace,
        createIntent: loginIntent,
        readTurn: request => loginTurn(request as Parameters<typeof loginTurn>[0]),
      },
    }),

    async probe(entry, options): Promise<LocalAgentStatus> {
      const mode = options?.nativeStorage ?? DEFAULT_NATIVE_STORAGE;
      const inheritHostConfig = options?.inheritHostConfig ?? adapterOptions.inheritHostConfig?.() ?? true;
      if (options?.manualRefresh) cooldown[mode].clear();
      if (inheritHostConfig) {
        const configHome = prepareOpenCodeConfigHome({ stateDir, nativeStorage: mode, inheritHostConfig });
        defaults[mode] = adapterOptions.defaultModel ?? (configHome ? readConfiguredOpenCodeDefaultModel(configHome) : undefined);
      } else {
        defaults[mode] = adapterOptions.defaultModel;
      }
      const manifest = buildManifest();
      const base = {
        manifest,
        id: manifest.id,
        label: manifest.label,
        enabled: entry.enabled,
        models: [],
        probedAt: Date.now(),
        available: false,
      };
      if (!entry.enabled) return base;

      const unavailable = (code: OpenCodeCode) => ({ ...base, code, error: openCodeMessage(code) });
      const { command } = resolveLocalAgentCommand('opencode', entry.command);
      if (!command) {
        return {
          ...unavailable('opencode_missing'),
          unavailableReason: 'missing-executable',
        };
      }
      if (!confinement.canConfine()) {
        return { ...unavailable('opencode_sandbox'), command };
      }

      const timeout = AbortSignal.timeout(20_000);
      const probeSignal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
      try {
        if (mode === 'isolated') adapterOptions.checkIsolated?.();
        const { version, declared } = await probeOpenCodeAcp(command, confinement, probeSignal, {
          stateDir, nativeStorage: mode, inheritHostConfig,
        });
        probeSignal.throwIfAborted();
        if (!supportedOpenCodeVersion(version)) {
          throw new OpenCodeFailure('opencode_handshake');
        }
        return {
          ...base,
          command,
          version,
          declared,
          available: true,
          verifiedReadOnlyShell: true,
          ...(declared.httpMcp ? { verifiedMcpBridge: 'http' as const } : {}),
        };
      } catch (err) {
        options?.signal?.throwIfAborted();
        const mapped = timeout.aborted
          ? new OpenCodeFailure('opencode_timeout')
          : mapOpenCodeError(err, probeSignal);
        return { ...unavailable(mapped.code), command };
      }
    },

    async manageSession(request) {
      if (request.action !== 'delete' || request.accountId !== undefined) return { status: 'unsupported' };
      if (request.nativeStorage === 'isolated') adapterOptions.checkIsolated?.();
      return { status: await deleteOpenCodeSession(stateDir, confinement, request) };
    },

    async executeTurn(run: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult> {
      if (run.agent !== 'opencode') throw new OpenCodeFailure('opencode_session_mismatch');
      if (!run.command) throw new OpenCodeFailure('opencode_missing');
      if (!confinement.canConfine()) throw new OpenCodeFailure('opencode_sandbox');

      const signal = AbortSignal.any([run.signal, AbortSignal.timeout(run.timeoutMs)]);
      signal.throwIfAborted();

      const cwd = await realpath(run.cwd).catch(() => {
        throw new OpenCodeFailure('opencode_workspace');
      });

      const storage = run.nativeStorage ?? DEFAULT_NATIVE_STORAGE;
      if (storage === 'isolated') adapterOptions.checkIsolated?.();
      const inheritHostConfig = run.inheritHostConfig ?? adapterOptions.inheritHostConfig?.() ?? true;
      const authCooldown = cooldown[storage];
      const dialect = createOpenCodeDialect({
        command: run.command,
        nativeStorage: storage,
        inheritHostConfig,
        runId: run.runId ?? 'opencode-turn',
        stateDir,
        systemInstructions: run.systemInstructions,
        onObservedDefaultModel: modelId => {
          defaults[storage] = modelId;
        },
      });

      const bridge = run.capabilityBridge;
      const bridgeServerName = bridge?.serverName;
      const bridgeTools = bridge?.toolNames;
      const mcpServers = bridge
        ? (http: boolean) => (http ? [bridge.toAcpMcpServer({ preferHttp: true })] : [])
        : undefined;

      const executeWithPrompt = async (promptText: string) => {
        const result = await runAcpDelegatedTurn(dialect, confinement, {
          cwd,
          prompt: promptText,
          images: run.images,
          model: run.cliModel,
          effort: run.cliEffort,
          mode: run.allowWrite ? 'workspace-write' : 'read-only',
          approvalMode: 'auto',
          resumeThreadId: run.resumeThreadId,
          turnIndex: run.turnIndex,
          timeoutMs: run.timeoutMs,
          signal,
          additionalReadRoots: run.additionalReadRoots,
          ...(run.hostFullAccess ? { hostFullAccess: true } : {}),
          bridgeServerName,
          bridgeTools,
          mcpServers,
          onSessionReady: threadId => {
            run.onEvent?.({
              kind: 'phase',
              summary: 'OpenCode session ready',
              threadId,
              openCodeGrant: {
                skillSent: Boolean(run.turnSkill),
                ...(login ? { nativeLogin: true } : {}),
                ...(run.images?.length ? { imageSent: true } : {}),
                ...(bridgeTools?.length ? { contextTools: [...bridgeTools] } : {}),
              },
            });
          },
          onEvent: run.onEvent,
          onLiveControl: control => {
            if (!run.onLiveControl) return;
            run.onLiveControl(
              control
                ? {
                    steer: async () => false,
                    interrupt: control.interrupt,
                  }
                : undefined,
            );
          },
        });

        return {
          response: result.response,
          threadId: result.threadId,
          durationMs: result.durationMs,
          continuationMode: run.resumeThreadId ? ('resumed_thread' as const) : ('new_thread' as const),
          ...(result.resumedVia ? { resumedVia: result.resumedVia } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.policyDenials ? { policyDenials: result.policyDenials } : {}),
          ...(result.pendingQuestion ? { pendingQuestion: result.pendingQuestion } : {}),
        };
      };

      const effectiveModel = run.cliModel || defaults[storage];
      try {
        const result = run.turnSkill
          ? await run.turnSkill(run.cliModel, signal, skillBody =>
              executeWithPrompt(`${run.prompt}\n\n${skillBody}`),
            )
          : await executeWithPrompt(run.prompt);
        authCooldown.recordSuccess(effectiveModel);
        return result;
      } catch (error) {
        if (signal.aborted) throw openCodeAbort(signal);
        const mapped = mapOpenCodeError(error, signal);
        if (mapped.code === 'opencode_quota') {
          authCooldown.recordFailure(effectiveModel, 'quota');
        } else if (mapped.code === 'opencode_rate_limit') {
          authCooldown.recordFailure(effectiveModel, 'rate_limit');
        } else if (mapped.code === 'opencode_auth' || mapped.code === 'opencode_forbidden') {
          authCooldown.recordFailure(effectiveModel, 'auth');
        }
        throw mapped;
      }
    },
  };
}
