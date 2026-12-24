import { AccountModelUnsupportedError } from '../../core/agent-adapter.ts';
import { parseCodexModelList, parseCodexRateLimits, type AgentAccountStatus, type LocalAgentModelEntry,
  type LocalAgentQuotaInfo, type LocalAgentStatus } from '../../core/local-agents.ts';
import { CodexSignedOutError, inspectCodex, readCodexIdentity, type CodexAccounts } from '../dsh/codex-accounts.ts';
import { CodexAutoReviewError, CodexTurnFailure, RpcError, type CodexConnection } from '../dsh/local-agent-codex-rpc.ts';
import type { AgentConfinement } from '../sandbox/types.ts';
import { createCodexAdapter, editCodexSession, executeCodexTurn } from './codex-adapter.ts';
import type { AgentAdapter } from './types.ts';

const cliSelector = 'codex-cli';

interface Inventory {
  models: LocalAgentModelEntry[];
  quota?: LocalAgentQuotaInfo;
}

async function inventory(rpc: CodexConnection, identity: string): Promise<Inventory> {
  const current = await readCodexIdentity(rpc).catch(error => {
    if (error instanceof CodexSignedOutError || error instanceof CodexTurnFailure) throw error;
    throw new CodexTurnFailure('CODEX_IDENTITY_UNCONFIRMED');
  });
  if (current !== identity) throw new CodexTurnFailure('CODEX_IDENTITY_CHANGED');
  const [data, limits] = await Promise.all([
    rpc.call('model/list', {}), rpc.call('account/rateLimits/read', {}).catch(() => undefined),
  ]);
  const models = parseCodexModelList(data).filter(m => /^[\w.-]{1,128}$/.test(m.id)).map(m => ({
    id: m.id, label: m.id, cliModel: m.id, efforts: m.efforts.filter(e => /^[a-z]{1,16}$/.test(e)),
    serviceTiers: m.serviceTiers?.filter(t => t === 'priority') ?? [],
    ...(m.imageInput !== undefined && { imageInput: m.imageInput }), ...(m.isDefault && { isDefault: true }),
  }));
  const quota = parseCodexRateLimits(limits);
  if (quota) {
    delete quota.planType;
    delete quota.creditsBalance;
  }
  return { models, ...(quota && { quota }) };
}

type AccountProbe = { accountId: string; label: string; data?: Inventory; signedIn?: boolean };

function combine(cli: LocalAgentStatus, additional: AccountProbe[]) {
  const models = new Map<string, LocalAgentModelEntry>();
  const accounts: AgentAccountStatus[] = [];
  function include({ accountId, label, data, signedIn }: AccountProbe, implicit = false) {
    const catalog = data?.models ?? [];
    const reportsTiers = catalog.some(m => m.serviceTiers !== undefined);
    accounts.push({
      accountId, label, ...(signedIn !== undefined && { signedIn }),
      modelsComplete: true, models: catalog.map(m => m.id),
      modelEfforts: Object.fromEntries(catalog.map(m => [m.id, m.efforts])),
      modelCapabilities: Object.fromEntries(catalog.map(m => [m.id, {
        ...(m.imageInput !== undefined && { imageInput: m.imageInput }),
        ...(reportsTiers && { fastTier: m.serviceTiers?.includes('priority') === true }),
      }])),
      quotaState: data?.quota?.status ?? 'unknown', ...(data?.quota && { quota: data.quota }),
      ...(implicit && { implicit: true, preferred: true }),
    });
    for (const model of catalog) {
      const prior = models.get(model.id);
      if (!prior) models.set(model.id, { ...model });
      // Keep the original CLI's model metadata. Eligibility uses each account's own observations.
      else prior.efforts = [...new Set([...prior.efforts, ...model.efforts])];
    }
  }
  // The CLI may use a custom provider which explicitly requires no OpenAI login.
  // This selector is distinct from all cx-... records and never enters a turn.
  include({ accountId: cliSelector, label: 'Codex CLI',
    ...(cli.available && cli.signedIn !== false && { data: cli }),
    ...(cli.signedIn !== undefined && { signedIn: cli.signedIn }) }, true);
  for (const row of additional) include(row);
  const signedIn = accounts.some(a => a.signedIn === true);
  const allSignedOut = accounts.every(a => a.signedIn === false);
  return {
    id: cli.id, label: cli.label, enabled: cli.enabled, probedAt: cli.probedAt,
    ...(cli.available && cli.defaultServiceTier && { defaultServiceTier: cli.defaultServiceTier }),
    ...(cli.version && { version: cli.version }), ...(cli.command && { command: cli.command }),
    available: !!cli.command && models.size > 0,
    ...((signedIn || allSignedOut) && !(cli.available && cli.signedIn === undefined) && { signedIn }),
    models: [...models.values()], accounts,
  };
}

export function createAccountCodexAdapter(
  manager: CodexAccounts,
  stateDir?: string,
  checkIsolated?: () => void,
  inheritHostConfig?: () => boolean,
  confinement?: AgentConfinement,
): AgentAdapter {
  const cli = createCodexAdapter(stateDir, checkIsolated, inheritHostConfig, confinement);
  const lifetime = manager.lifetime.signal;
  const buildManifest = () => ({ ...cli.manifest, multiAccount: true, implicitAccountId: cliSelector });
  return {
    ...cli,
    get manifest() {
      return buildManifest();
    },
    async probe(entry, options) {
      const signal = options?.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
      const manifest = buildManifest();
      const status = { ...await cli.probe(entry, { ...options, signal }), manifest };
      const { command } = status;
      if (!command || !entry.enabled) return status;
      let enabled;
      try { enabled = manager.store.list().accounts.filter(a => a.enabled); }
      catch { return status; } // A broken store cannot introduce a named binding.
      if (!enabled.length) return status;
      const rows = await Promise.all(enabled.map(async ({ accountId, label }) => {
        try {
          return await manager.store.use(accountId, command, async (home, identity): Promise<AccountProbe> => {
            try {
              const data = await inspectCodex(command, home, signal, rpc => inventory(rpc, identity),
                options?.inheritHostConfig ?? inheritHostConfig?.() ?? true);
              return { accountId, label, data, signedIn: true };
            } catch (error) {
              // Only an explicit sign-out is conclusive. A failed RPC supplies no usable models.
              return { accountId, label, ...(error instanceof CodexSignedOutError && { signedIn: false }) };
            }
          });
        } catch { return { accountId, label, signedIn: false }; } // Invalid local account binding.
      }));
      signal.throwIfAborted();
      return { ...combine(status, rows), manifest: buildManifest() };
    },
    async manageSession(request) {
      const { accountId, command } = request;
      const signal = AbortSignal.any([lifetime, request.signal]);
      if (accountId === undefined) return cli.manageSession!({ ...request, signal });
      return manager.store.use(accountId, command, (home, identity) =>
        inspectCodex(command, home, signal, async rpc => {
          if (await readCodexIdentity(rpc) !== identity) throw new Error('Codex identity changed');
          return editCodexSession(rpc, { ...request, signal });
        }, request.inheritHostConfig ?? inheritHostConfig?.() ?? true));
    },
    async executeTurn(request) {
      const { accountId, command } = request;
      if (accountId === undefined) return cli.executeTurn(request);
      const signal = AbortSignal.any([lifetime, request.signal]);
      try {
        signal.throwIfAborted();
        return await manager.store.use(accountId, command, (home, identity) =>
          executeCodexTurn({
            ...(stateDir && { stateDir }), ...request, inheritHostConfig: request.inheritHostConfig ?? inheritHostConfig?.() ?? true, signal,
          }, {
            home, accountId,
            async verify(rpc) {
              // Only this identity check precedes thread creation and prompt delivery.
              let data: Inventory;
              try { data = await inventory(rpc, identity); }
              catch (error) {
                if (error instanceof CodexSignedOutError)
                  throw new AccountModelUnsupportedError(accountId, request.cliModel, 'Managed Codex account is signed out.', true, 'SIGNED_OUT');
                throw error;
              }
              if (data.quota?.status === 'exhausted')
                throw new AccountModelUnsupportedError(accountId, request.cliModel, 'Codex quota exhausted.', true, 'QUOTA_EXHAUSTED');
              const model = data.models.find(m => m.id === request.cliModel);
              if (!model ||
                  (request.cliEffort && !model.efforts.includes(request.cliEffort)) ||
                  ((request.images?.length || request.requiresImage) && model.imageInput !== true) ||
                  (request.fastMode && request.modelSupportsFastTier !== false && model.serviceTiers !== undefined && !model.serviceTiers.includes('priority')))
                throw new AccountModelUnsupportedError(accountId, request.cliModel, 'Codex model or capabilities unavailable', true);
            },
          }, confinement));
      } catch (err) {
        if (signal.aborted) throw new Error('Codex execution cancelled');
        if (err instanceof AccountModelUnsupportedError || err instanceof CodexAutoReviewError || err instanceof CodexTurnFailure) throw err;
        if (err instanceof RpcError) throw new CodexTurnFailure('CODEX_RPC_FAILED');
        throw new Error('Managed Codex turn failed. Check the account and configuration.');
      }
    },
  };
}
