import { realpath } from 'node:fs/promises';
import { BUILTIN_AGENT_MANIFESTS } from '../../core/agent-adapter.ts';
import { type LocalAgentStatus } from '../../core/local-agents.ts';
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
import { createOpenCodeDialect, mapOpenCodeError, probeOpenCodeAcp } from '../engines/opencode/dialect.ts';
import type { NativeLogin } from '../engines/opencode/native-login.ts';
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
): AgentAdapter {
  return createOpenCodeAdapter(stateDir, { confinement, login });
}

export function createOpenCodeAdapter(
  stateDir: string,
  optionsOrUnused?: OpenCodeAdapterOptions | unknown,
  _unusedIdentities?: unknown,
  _unusedRoutingAccounts?: unknown,
  legacyLogin?: NativeLogin,
): AgentAdapter {
  const opts: OpenCodeAdapterOptions =
    optionsOrUnused &&
    typeof optionsOrUnused === 'object' &&
    ('confinement' in optionsOrUnused ||
      'login' in optionsOrUnused ||
      'authCooldown' in optionsOrUnused ||
      'defaultModel' in optionsOrUnused)
      ? (optionsOrUnused as OpenCodeAdapterOptions)
      : { ...(legacyLogin ? { login: legacyLogin } : {}) };

  const confinement = opts.confinement ?? createAgentConfinement({ stateDir });
  const login = opts.login;
  const authCooldown = opts.authCooldown ?? createOpenCodeAuthCooldown();
  let observedDefaultModel = opts.defaultModel ?? readConfiguredOpenCodeDefaultModel();

  const applyModelPreferences = (status: LocalAgentStatus): LocalAgentStatus => {
    if (!status.models.length) return status;
    // Preserve exact row object references so WeakMap login leases remain valid.
    const filtered = authCooldown.filterHealthyModels(status.models);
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
        project: (base: LocalAgentStatus) => applyModelPreferences(login.project(base, observedDefaultModel)),
        load: login.load,
        forget: login.forget,
      },
    }),

    async probe(entry, options): Promise<LocalAgentStatus> {
      authCooldown.clear();
      observedDefaultModel = opts.defaultModel ?? readConfiguredOpenCodeDefaultModel() ?? observedDefaultModel;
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
        const { version, declared } = await probeOpenCodeAcp(command, confinement, probeSignal);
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
        const code: OpenCodeCode = timeout.aborted
          ? 'opencode_timeout'
          : err instanceof OpenCodeFailure
            ? err.code
            : 'opencode_sandbox';
        return { ...unavailable(code), command };
      }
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

      const dialect = createOpenCodeDialect({
        command: run.command,
        runId: run.runId ?? 'opencode-turn',
        stateDir,
        systemInstructions: run.systemInstructions,
        onObservedDefaultModel: modelId => {
          observedDefaultModel = modelId;
        },
      });

      const bridge = run.capabilityBridge;
      const openCodeContext = bridge?.openCode;
      const bridgeServerName = openCodeContext?.serverName ?? bridge?.serverName;
      const bridgeTools = openCodeContext?.toolNames ?? bridge?.toolNames;
      const mcpServers = bridge
        ? (http: boolean) => {
            if (openCodeContext?.openLogin) {
              return [openCodeContext.openLogin() as ReturnType<typeof bridge.toAcpMcpServer>];
            }
            return [bridge.toAcpMcpServer({ preferHttp: http })];
          }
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
        };
      };

      try {
        const result = run.turnSkill
          ? await run.turnSkill(run.cliModel, signal, skillBody =>
              executeWithPrompt(`${run.prompt}\n\n${skillBody}`),
            )
          : await executeWithPrompt(run.prompt);
        authCooldown.recordSuccess(run.cliModel);
        return result;
      } catch (error) {
        if (signal.aborted) throw openCodeAbort(signal);
        const mapped = mapOpenCodeError(error, signal);
        if (mapped.code === 'opencode_auth' || mapped.code === 'opencode_forbidden') {
          authCooldown.recordAuthFailure(run.cliModel);
        }
        throw mapped;
      }
    },
  };
}
