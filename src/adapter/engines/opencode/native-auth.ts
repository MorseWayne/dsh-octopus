import type {
  OpenCodeCredentialSummary,
  OpenCodeIntegrationMethod,
  OpenCodeIntegrationSummary,
  OpenCodeOAuthAttempt,
  OpenCodeOAuthStatus,
} from '../../../core/opencode-providers.ts';
import type { ManagedService } from './managed-service.ts';
import { apiRequest } from './service-http.ts';

const POPULAR_INTEGRATIONS = [
  'openai', 'anthropic', 'google', 'deepseek', 'openrouter', 'github-copilot', 'opencode', 'xai', 'groq', 'mistral',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSafeAuthUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
}

function parseMethods(raw: unknown): OpenCodeIntegrationMethod[] {
  if (!Array.isArray(raw)) return [];
  const methods: OpenCodeIntegrationMethod[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== 'string') continue;
    if (item.type === 'key') {
      methods.push({
        type: 'key',
        ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim().slice(0, 80) } : {}),
      });
    } else if (item.type === 'oauth' && typeof item.id === 'string' && item.id.trim()) {
      methods.push({
        type: 'oauth',
        id: item.id.trim(),
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : 'OAuth',
      });
    } else if (item.type === 'env' && Array.isArray(item.names)) {
      const names = item.names.filter((n): n is string => typeof n === 'string' && /^[A-Z0-9_]{2,64}$/.test(n));
      if (names.length) methods.push({ type: 'env', names });
    }
  }
  return methods;
}

export async function listOpenCodeIntegrations(
  managed: ManagedService,
  caller: AbortSignal,
): Promise<OpenCodeIntegrationSummary[]> {
  return managed.use(caller, async (service, signal) => {
    const body = await apiRequest(service, { method: 'GET', path: '/api/integration', limit: 2 * 1024 * 1024 }, signal);
    const rows = isRecord(body) && Array.isArray(body.data) ? body.data : [];
    const list: OpenCodeIntegrationSummary[] = [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.id !== 'string' || !row.id.trim()) continue;
      const methods = parseMethods(row.methods);
      // Only expose integrations that can be connected with key or oauth (or already connected).
      const connections = Array.isArray(row.connections) ? row.connections : [];
      const connected = connections.filter(c => isRecord(c) && c.status === undefined).length;
      const interactive = methods.some(m => m.type === 'key' || m.type === 'oauth');
      if (!interactive && !connected) continue;
      list.push({
        id: row.id.trim(),
        name: typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 80) : row.id.trim(),
        methods,
        connected,
      });
    }
    const rank = (id: string) => {
      const idx = POPULAR_INTEGRATIONS.indexOf(id as typeof POPULAR_INTEGRATIONS[number]);
      return idx >= 0 ? idx : POPULAR_INTEGRATIONS.length;
    };
    return list.sort((a, b) =>
      Number(b.connected > 0) - Number(a.connected > 0) ||
      rank(a.id) - rank(b.id) ||
      a.name.localeCompare(b.name),
    );
  });
}

export async function connectOpenCodeKey(
  managed: ManagedService,
  input: { integrationID: string; key: string; label?: string | undefined },
  caller: AbortSignal,
): Promise<void> {
  await managed.use(caller, async (service, signal) => {
    await apiRequest(service, {
      method: 'POST',
      path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/key`,
      body: {
        key: input.key,
        ...(input.label?.trim() ? { label: input.label.trim().slice(0, 64) } : {}),
      },
    }, signal);
  }, 20_000);
}

export async function startOpenCodeOAuth(
  managed: ManagedService,
  input: { integrationID: string; methodID: string; label?: string | undefined },
  caller: AbortSignal,
): Promise<OpenCodeOAuthAttempt> {
  return managed.use(caller, async (service, signal) => {
    const body = await apiRequest(service, {
      method: 'POST',
      path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth`,
      body: {
        methodID: input.methodID,
        ...(input.label?.trim() ? { label: input.label.trim().slice(0, 64) } : {}),
      },
    }, signal);
    const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
    if (!data || typeof data.attemptID !== 'string' || !data.attemptID.trim() || !isSafeAuthUrl(data.url)) {
      throw new Error('Invalid OpenCode OAuth attempt response');
    }
    const mode = data.mode === 'code' ? 'code' : 'auto';
    const time = isRecord(data.time) ? data.time : undefined;
    const expiresAt = typeof time?.expires === 'number' && Number.isFinite(time.expires) ? time.expires : undefined;
    return {
      attemptID: data.attemptID.trim(),
      url: data.url,
      instructions: typeof data.instructions === 'string' ? data.instructions.slice(0, 500) : '',
      mode,
      ...(data.paste === true ? { paste: true } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }, 20_000);
}

export async function pollOpenCodeOAuth(
  managed: ManagedService,
  input: { integrationID: string; attemptID: string },
  caller: AbortSignal,
): Promise<OpenCodeOAuthStatus> {
  return managed.use(caller, async (service, signal) => {
    const body = await apiRequest(service, {
      method: 'GET',
      path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}`,
    }, signal);
    const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
    const status = data?.status;
    if (status !== 'pending' && status !== 'complete' && status !== 'failed' && status !== 'expired') {
      throw new Error('Invalid OpenCode OAuth status');
    }
    return {
      status,
      ...(typeof data?.message === 'string' && data.message.trim() ? { message: data.message.trim().slice(0, 240) } : {}),
    };
  });
}

export async function completeOpenCodeOAuth(
  managed: ManagedService,
  input: { integrationID: string; attemptID: string; code: string },
  caller: AbortSignal,
): Promise<void> {
  await managed.use(caller, async (service, signal) => {
    await apiRequest(service, {
      method: 'POST',
      path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}/complete`,
      body: { code: input.code },
    }, signal);
  }, 20_000);
}

export async function cancelOpenCodeOAuth(
  managed: ManagedService,
  input: { integrationID: string; attemptID: string },
  caller: AbortSignal,
): Promise<void> {
  await managed.use(caller, async (service, signal) => {
    await apiRequest(service, {
      method: 'DELETE',
      path: `/api/integration/${encodeURIComponent(input.integrationID)}/connect/oauth/${encodeURIComponent(input.attemptID)}`,
    }, signal);
  });
}

export async function listOpenCodeCredentials(
  managed: ManagedService,
  caller: AbortSignal,
): Promise<OpenCodeCredentialSummary[]> {
  return managed.use(caller, async (service, signal) => {
    const body = await apiRequest(service, { method: 'GET', path: '/api/credential', limit: 1024 * 1024 }, signal);
    const rows = isRecord(body) && Array.isArray(body.data) ? body.data : [];
    const list: OpenCodeCredentialSummary[] = [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.id !== 'string' || typeof row.integrationID !== 'string') continue;
      const value = isRecord(row.value) ? row.value : undefined;
      const type = value?.type === 'oauth' || value?.type === 'key' || value?.type === 'external' ? value.type : 'key';
      // Deliberately drop all secret fields (`key`, `access`, `refresh`, `metadata`).
      list.push({
        id: row.id,
        integrationID: row.integrationID,
        label: typeof row.label === 'string' && row.label.trim() ? row.label.trim().slice(0, 80) : row.integrationID,
        active: row.active === true,
        type,
      });
    }
    return list;
  });
}

export async function activateOpenCodeCredential(
  managed: ManagedService,
  credentialID: string,
  caller: AbortSignal,
): Promise<void> {
  await managed.use(caller, async (service, signal) => {
    await apiRequest(service, {
      method: 'POST',
      path: `/api/credential/${encodeURIComponent(credentialID)}/activate`,
    }, signal);
  });
}

export async function removeOpenCodeCredential(
  managed: ManagedService,
  credentialID: string,
  caller: AbortSignal,
): Promise<void> {
  await managed.use(caller, async (service, signal) => {
    await apiRequest(service, {
      method: 'DELETE',
      path: `/api/credential/${encodeURIComponent(credentialID)}`,
    }, signal);
  });
}
