import type { NativeStorage } from '../../../core/local-agents.ts';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIsolatedAgentEnv, ensureLoopbackNoProxy } from '../../sandbox/isolated-env.ts';
import { prepareOpenCodeConfigHome } from './host-config.ts';
import { loginModel } from '../../../core/opencode-login.ts';
import {
  openCodeAbort,
  OpenCodeFailure,
  supportedOpenCodeVersion,
  type OpenCodeCode,
  type OpenCodeDeclarations,
} from '../../../core/opencode.ts';
import {
  AcpClient,
  AcpProcessExitError,
  AcpRpcError,
  AcpTimeoutError,
  OPENCODE_MINIMUM_VERSION,
  supportsMcpHttp,
  supportsSessionLoad,
  supportsSessionResume,
  type AcpDelegatedTurnInput,
  type AcpDialect,
  type SessionLoadResult,
  type SessionNewResult,
  type SessionResumeResult,
} from '../../acp/index.ts';
import { StorageOverlap } from '../../sandbox/isolated-home.ts';
import type { AgentConfinement, ConfinementMode } from '../../sandbox/types.ts';
import { openNativeDirectory } from './native-directory.ts';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Builds clean declarative OpenCode 2.x config rules.
 * Filesystem write boundaries & credential masks are enforced by Layer 1 (`AgentConfinement`),
 * while bash/MCP/edit approvals are governed by Layer 3 (`decideDelegatedPermission`).
 */
export function buildOpenCodeConfig(options: {
  readonly mode: ConfinementMode;
  readonly model?: string | undefined;
  readonly systemInstructions?: string | undefined;
  readonly mcpServerName?: string | undefined;
  readonly mcpToolNames?: readonly string[] | undefined;
}): Record<string, unknown> {
  const mcpRules = (options.mcpToolNames ?? []).flatMap(name =>
    options.mcpServerName
      ? [
          { action: `${options.mcpServerName}_${name}`, resource: '*', effect: 'allow' },
          { action: `${options.mcpServerName}.${name}`, resource: '*', effect: 'allow' },
          { action: `mcp_${options.mcpServerName}_${name}`, resource: '*', effect: 'allow' },
        ]
      : [{ action: name, resource: '*', effect: 'allow' }],
  );

  const permissions =
    options.mode === 'read-only'
      ? [
          { action: '*', resource: '*', effect: 'ask' },
          { action: 'read', resource: '*', effect: 'allow' },
          { action: 'grep', resource: '*', effect: 'allow' },
          { action: 'glob', resource: '*', effect: 'allow' },
          { action: 'list', resource: '*', effect: 'allow' },
          { action: 'edit', resource: '*', effect: 'deny' },
          { action: 'write', resource: '*', effect: 'deny' },
          { action: 'patch', resource: '*', effect: 'deny' },
          { action: 'apply_patch', resource: '*', effect: 'deny' },
          { action: 'multiedit', resource: '*', effect: 'deny' },
          { action: 'bash', resource: '*', effect: 'ask' },
          { action: 'shell', resource: '*', effect: 'ask' },
          { action: 'external_directory', resource: '*', effect: 'ask' },
          ...mcpRules,
        ]
      : [
          { action: '*', resource: '*', effect: 'ask' },
          { action: 'read', resource: '*', effect: 'allow' },
          { action: 'grep', resource: '*', effect: 'allow' },
          { action: 'glob', resource: '*', effect: 'allow' },
          { action: 'list', resource: '*', effect: 'allow' },
          { action: 'edit', resource: '*', effect: 'allow' },
          { action: 'write', resource: '*', effect: 'allow' },
          { action: 'patch', resource: '*', effect: 'allow' },
          { action: 'apply_patch', resource: '*', effect: 'allow' },
          { action: 'multiedit', resource: '*', effect: 'allow' },
          { action: 'bash', resource: '*', effect: 'ask' },
          { action: 'shell', resource: '*', effect: 'ask' },
          { action: 'external_directory', resource: '*', effect: 'ask' },
          ...mcpRules,
        ];

  const baseSystem =
    options.mode === 'read-only'
      ? 'The workspace is read-only. Use read, grep, glob, list, or read-only shell commands to inspect the codebase directly.'
      : 'Edit files inside the isolated workspace and run local checks (tests, typecheck, git status/diff/commit). Do not run git push.';
  const extra = options.systemInstructions?.trim();
  const system = extra ? `${baseSystem}\n\n${extra}` : baseSystem;

  return {
    update: 'disable',
    share: 'disabled',
    snapshots: false,
    automations: false,
    warming: false,
    default_agent: 'build',
    permissions,
    ...(options.model ? { model: options.model } : {}),
    agents: {
      build: {
        mode: 'primary',
        ...(options.model ? { model: options.model } : {}),
        permissions,
        system,
      },
    },
  };
}

export function buildOpenCodeEnv(
  dataDir: string,
  config: Record<string, unknown>,
  mode?: NativeStorage,
  configHome?: string,
): NodeJS.ProcessEnv {
  const overrides: NodeJS.ProcessEnv = {
    XDG_DATA_HOME: dirname(dataDir),
    XDG_CACHE_HOME: '/tmp/opencode-cache',
    XDG_STATE_HOME: '/tmp/opencode-state',
    XDG_CONFIG_HOME: configHome ?? '/tmp/opencode-config',
    TMPDIR: '/tmp',
    OPENCODE_CLIENT: 'acp',
    OPENCODE_ENABLE_QUESTION_TOOL: 'false',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_LSP: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  };
  if (mode === 'isolated') {
    return buildIsolatedAgentEnv(overrides);
  }
  const sharedEnv: NodeJS.ProcessEnv = { ...process.env };
  delete sharedEnv.OPENCODE_DB;
  delete sharedEnv.OPENCODE_CONFIG;
  delete sharedEnv.OPENCODE_CONFIG_DIR;
  Object.assign(sharedEnv, overrides);
  ensureLoopbackNoProxy(sharedEnv);
  return sharedEnv;
}

function mapRpcError(error: AcpRpcError): OpenCodeCode {
  const data = isObject(error.data) ? error.data : {};
  const status = data.status ?? data.statusCode;
  const text = `${error.message} ${typeof data.message === 'string' ? data.message : ''}`;
  if (status === 429 || data.code === 'provider.free-limit') return 'opencode_rate_limit';
  if (status === 403) return 'opencode_forbidden';
  if (status === 408 || status === 504) return 'opencode_timeout';
  if (
    status === 401 ||
    /\b(?:API_KEY_INVALID|invalid_api_key|authentication required|API key not valid|unauthorized|not signed in)\b/i.test(text)
  ) {
    return 'opencode_auth';
  }
  if (error.code === -32800) return 'opencode_peer_cancelled';
  if (/\b(?:session|thread)\b.*\b(?:not found|missing|unknown|does not exist)\b/i.test(text)) {
    return 'opencode_resume';
  }
  return 'opencode_upstream';
}

export function mapOpenCodeError(error: unknown, signal?: AbortSignal): OpenCodeFailure {
  if (error instanceof OpenCodeFailure) return error;
  if (signal?.aborted) return openCodeAbort(signal);
  if (error instanceof AcpTimeoutError) return new OpenCodeFailure('opencode_timeout');
  if (error instanceof AcpRpcError) return new OpenCodeFailure(mapRpcError(error));
  if (error instanceof AcpProcessExitError) return new OpenCodeFailure('opencode_disconnected');
  if (error instanceof StorageOverlap) return new OpenCodeFailure('opencode_workspace');
  const message = error instanceof Error ? error.message : String(error);
  const errCode = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  if (errCode === 'unsafe_account_location' || /overlaps (?:isolated|protected)/i.test(message)) {
    return new OpenCodeFailure('opencode_workspace');
  }
  if (/unsafe isolated|invalid isolated storage/i.test(message)) {
    return new OpenCodeFailure('opencode_data_directory');
  }
  if (/protocol version|below minimum|handshake/i.test(message)) return new OpenCodeFailure('opencode_handshake');
  if (/does not support session load|session.*missing/i.test(message)) return new OpenCodeFailure('opencode_resume');
  if (/completed without a final text/i.test(message)) return new OpenCodeFailure('opencode_incomplete');
  if (/cancelled/i.test(message)) return new OpenCodeFailure('opencode_peer_cancelled');
  if (/bwrap|bubblewrap|sandbox|confinement|user namespace|socat|EROFS/i.test(message)) {
    return new OpenCodeFailure('opencode_sandbox');
  }
  if (/model|effort/i.test(message)) return new OpenCodeFailure('opencode_model');
  return new OpenCodeFailure('opencode_probe_error');
}

export interface OpenCodeProbeResult {
  readonly version: string;
  readonly declared: OpenCodeDeclarations;
}

/**
 * Probes an OpenCode CLI executable over ACP inside `AgentConfinement` (`read-only`)
 * using semantic version floor checks (>= 2.0.0) instead of hardcoded ELF SHA-256 digests.
 */
export async function probeOpenCodeAcp(
  command: string,
  confinement: AgentConfinement,
  signal: AbortSignal,
  storage?: Pick<OpenCodeDialectOptions, 'stateDir' | 'nativeStorage' | 'inheritHostConfig'>,
): Promise<OpenCodeProbeResult> {
  signal.throwIfAborted();
  const temp = await mkdtemp(join(tmpdir(), 'octo-oc-probe-'));
  const probeWorkspace = join(temp, 'ws');
  const probeState = join(temp, 'state');
  let client: AcpClient | undefined;
  const onAbort = () => client?.dispose();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await mkdir(probeWorkspace, { recursive: true });
    await mkdir(probeState, { recursive: true, mode: 0o700 });
    const data = await openNativeDirectory('data', homedir(), process.getuid?.() ?? 0, signal, probeWorkspace, storage);
    const configHome = prepareOpenCodeConfigHome({
      stateDir: storage?.stateDir,
      nativeStorage: storage?.nativeStorage,
      inheritHostConfig: storage?.inheritHostConfig,
    });
    const confined = await confinement.prepare(
      [command, 'acp'],
      {
        sessionId: 'opencode-probe',
        mode: 'read-only',
        workspaceRoot: probeWorkspace,
        engineWritableRoots: [probeState, data.path],
        ...(configHome ? { additionalReadRoots: [configHome] } : {}),
        activeAccountHome: data.path,
        stateDir: storage?.stateDir,
        executablePath: command,
      },
      signal,
    );
    const [bin, ...args] = confined.argv;
    if (!bin) throw new OpenCodeFailure('opencode_sandbox');
    client = new AcpClient({
      bin,
      args,
      cwd: confined.cwd,
      label: 'opencode',
      env: {
        ...buildOpenCodeEnv(data.path, {}, storage?.nativeStorage, configHome ?? probeState),
        HOME: probeState,
        XDG_CONFIG_HOME: configHome ?? probeState,
        XDG_CACHE_HOME: probeState,
        XDG_STATE_HOME: probeState,
      },
      defaultTimeoutMs: 15_000,
      clientInfo: { name: 'octopus', version: '3' },
    });
    client.start();
    const init = await client.initialize();
    signal.throwIfAborted();
    const version = init.agentInfo?.version;
    if (init.protocolVersion !== 1 || !supportedOpenCodeVersion(version)) {
      throw new OpenCodeFailure('opencode_handshake');
    }
    const caps = init.agentCapabilities;
    const sessions = isObject(caps?.sessionCapabilities) ? caps.sessionCapabilities : {};
    const declared: OpenCodeDeclarations = {
      loadSession: supportsSessionLoad(init),
      resume: supportsSessionResume(init),
      fork: isObject(sessions.fork) || sessions.fork === true,
      httpMcp: supportsMcpHttp(init),
      image: caps?.promptCapabilities?.image === true,
    };
    return { version, declared };
  } catch (error) {
    throw mapOpenCodeError(error, signal);
  } finally {
    signal.removeEventListener('abort', onAbort);
    client?.dispose();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

export interface OpenCodeDialectOptions {
  readonly nativeStorage?: NativeStorage | undefined;
  readonly inheritHostConfig?: boolean | undefined;
  readonly command: string;
  readonly runId: string;
  readonly stateDir?: string | undefined;
  readonly systemInstructions?: string | undefined;
  readonly onObservedDefaultModel?: ((modelId: string) => void) | undefined;
}

export function createOpenCodeDialect(options: OpenCodeDialectOptions): AcpDialect {
  return {
    id: 'opencode',
    minimumVersion: OPENCODE_MINIMUM_VERSION,
    clientInfo: { name: 'octopus', version: '3' },
    async buildLaunch(input: AcpDelegatedTurnInput) {
      const uid = process.getuid?.() ?? 0;
      const storage = await openNativeDirectory('data', homedir(), uid, input.signal, input.cwd, options);
      const dataDir = storage.path;
      const configHome = prepareOpenCodeConfigHome({
        stateDir: options.stateDir,
        nativeStorage: options.nativeStorage,
        inheritHostConfig: options.inheritHostConfig,
      });
      const config = buildOpenCodeConfig({
        mode: input.mode,
        model: input.model,
        systemInstructions: options.systemInstructions,
        mcpServerName: input.bridgeServerName,
        mcpToolNames: input.bridgeTools,
      });
      const readRoots = [
        ...(input.additionalReadRoots ?? []),
        ...(configHome ? [configHome] : []),
      ];
      return {
        command: [options.command, 'acp'],
        env: buildOpenCodeEnv(dataDir, config, options.nativeStorage, configHome),
        confinement: {
          sessionId: options.runId,
          mode: input.mode,
          workspaceRoot: input.cwd,
          engineWritableRoots: [dataDir],
          activeAccountHome: dataDir,
          executablePath: options.command,
          ...(readRoots.length ? { additionalReadRoots: readRoots } : {}),
          stateDir: options.stateDir,
          gitWritePolicy: 'safe-commit',
        },
      };
    },
    verifyHandshake(init) {
      const version = init.agentInfo?.version;
      if (!supportedOpenCodeVersion(version)) {
        throw new OpenCodeFailure('opencode_handshake');
      }
    },
    async configureSession(
      client: AcpClient,
      sessionId: string,
      session: SessionNewResult | SessionLoadResult | SessionResumeResult,
      input: AcpDelegatedTurnInput,
    ) {
      const observedDefault = session.configOptions?.find(opt => opt.id === 'model')?.currentValue;
      if (typeof observedDefault === 'string' && loginModel(observedDefault)) {
        options.onObservedDefaultModel?.(observedDefault);
      }
      if (input.model) {
        try {
          await client.sessionSetConfigOption({ sessionId, configId: 'model', value: input.model });
        } catch (error) {
          if (error instanceof AcpRpcError) throw new OpenCodeFailure('opencode_model');
          throw error;
        }
      }
      if (input.effort) {
        try {
          await client.sessionSetConfigOption({ sessionId, configId: 'effort', value: input.effort });
        } catch (error) {
          if (error instanceof AcpRpcError) throw new OpenCodeFailure('opencode_model');
          throw error;
        }
      }
    },
    mapError(error, signal) {
      return mapOpenCodeError(error, signal);
    },
  };
}
