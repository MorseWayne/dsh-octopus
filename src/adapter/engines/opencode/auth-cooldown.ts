import { join } from 'node:path';
import { loginModel } from '../../../core/opencode-login.ts';
import { parseOpenCodeConfigFile, resolveHostOpenCodeConfigHome } from './host-config.ts';

export const DEFAULT_OPENCODE_AUTH_COOLDOWN_MS = 10 * 60_000;
export const DEFAULT_OPENCODE_QUOTA_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_OPENCODE_RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;

export type OpenCodeCooldownReason = 'auth' | 'quota' | 'rate_limit';

export interface OpenCodeCooldownTtls {
  readonly auth?: number | undefined;
  readonly quota?: number | undefined;
  readonly rate_limit?: number | undefined;
}

export interface OpenCodeCooldownExhaustion {
  readonly exhausted: boolean;
  readonly resetsAt?: number | undefined;
  readonly reason?: OpenCodeCooldownReason | undefined;
}

/** Extracts the provider prefix from a `provider/model` ref (or returns a bare provider ID). */
export function providerPrefixOfModel(modelOrProvider: string | undefined): string | undefined {
  if (typeof modelOrProvider !== 'string') return undefined;
  const trimmed = modelOrProvider.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf('/');
  const provider = slash > 0 ? trimmed.slice(0, slash) : trimmed;
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(provider) ? provider.toLowerCase() : undefined;
}

/**
 * Safely reads the non-secret top-level `model` preference from `$XDG_CONFIG_HOME/opencode/opencode.json(c)`
 * (or `~/.config/opencode/opencode.json(c)`), if configured by the user.
 */
export function readConfiguredOpenCodeDefaultModel(configHome?: string): string | undefined {
  const base = resolveHostOpenCodeConfigHome(configHome);
  const parsed = parseOpenCodeConfigFile(join(base, 'opencode'));
  const candidate = typeof parsed?.model === 'string' ? parsed.model.trim() : undefined;
  return candidate && loginModel(candidate) ? candidate : undefined;
}

export interface OpenCodeAuthCooldown {
  recordFailure(
    modelOrProvider: string | undefined,
    reason?: OpenCodeCooldownReason,
    now?: number,
    ttlMs?: number,
  ): string | undefined;
  recordAuthFailure(modelOrProvider: string | undefined, now?: number): string | undefined;
  recordSuccess(modelOrProvider: string | undefined): void;
  isCooledDown(modelOrProvider: string | undefined, now?: number): boolean;
  cooledDownProviders(now?: number): string[];
  filterHealthyModels<T extends { readonly id: string }>(models: readonly T[], now?: number): T[];
  allModelsCooledDown<T extends { readonly id: string }>(
    models: readonly T[],
    now?: number,
  ): OpenCodeCooldownExhaustion;
  clear(): void;
}

interface CooldownEntry {
  readonly expiresAt: number;
  readonly reason: OpenCodeCooldownReason;
}

/**
 * Lightweight in-memory provider cooldown so automatic routing stops picking
 * OpenCode providers whose stored credentials recently returned auth (401/403),
 * quota exhaustion (402), or rate limit (429) errors, while healthy providers
 * remain immediately usable and all-exhausted catalogs signal fallback routing.
 */
export function createOpenCodeAuthCooldown(
  ttlOrConfig: number | OpenCodeCooldownTtls = {},
): OpenCodeAuthCooldown {
  const ttls: Record<OpenCodeCooldownReason, number> =
    typeof ttlOrConfig === 'number'
      ? { auth: ttlOrConfig, quota: ttlOrConfig, rate_limit: ttlOrConfig }
      : {
          auth: ttlOrConfig.auth ?? DEFAULT_OPENCODE_AUTH_COOLDOWN_MS,
          quota: ttlOrConfig.quota ?? DEFAULT_OPENCODE_QUOTA_COOLDOWN_MS,
          rate_limit: ttlOrConfig.rate_limit ?? DEFAULT_OPENCODE_RATE_LIMIT_COOLDOWN_MS,
        };
  const entries = new Map<string, CooldownEntry>();

  const prune = (now: number) => {
    for (const [provider, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(provider);
    }
  };

  const recordFailure = (
    modelOrProvider: string | undefined,
    reason: OpenCodeCooldownReason = 'auth',
    now = Date.now(),
    ttlMs?: number,
  ): string | undefined => {
    const provider = providerPrefixOfModel(modelOrProvider);
    if (!provider) return undefined;
    const duration = ttlMs ?? ttls[reason];
    const nextExpiry = now + duration;
    const prev = entries.get(provider);
    // Keep the stricter/longer cooldown if a quota exhaustion already covers this provider.
    if (prev && prev.expiresAt > nextExpiry) {
      return provider;
    }
    entries.set(provider, { expiresAt: nextExpiry, reason });
    return provider;
  };

  return {
    recordFailure,
    recordAuthFailure(modelOrProvider, now = Date.now()) {
      return recordFailure(modelOrProvider, 'auth', now);
    },
    recordSuccess(modelOrProvider) {
      const provider = providerPrefixOfModel(modelOrProvider);
      if (provider) entries.delete(provider);
    },
    isCooledDown(modelOrProvider, now = Date.now()) {
      prune(now);
      const provider = providerPrefixOfModel(modelOrProvider);
      if (!provider) return false;
      const entry = entries.get(provider);
      return entry !== undefined && entry.expiresAt > now;
    },
    cooledDownProviders(now = Date.now()) {
      prune(now);
      return [...entries.keys()].sort();
    },
    filterHealthyModels<T extends { readonly id: string }>(models: readonly T[], now = Date.now()): T[] {
      prune(now);
      if (!entries.size || !models.length) return [...models];
      const healthy = models.filter(m => {
        const provider = providerPrefixOfModel(m.id);
        return !provider || !entries.has(provider);
      });
      // Never collapse to an empty catalog if every discovered provider is in cooldown.
      return healthy.length ? healthy : [...models];
    },
    allModelsCooledDown<T extends { readonly id: string }>(
      models: readonly T[],
      now = Date.now(),
    ): OpenCodeCooldownExhaustion {
      prune(now);
      if (!entries.size || !models.length) return { exhausted: false };
      let earliest: number | undefined;
      let reason: OpenCodeCooldownReason | undefined;
      for (const m of models) {
        const provider = providerPrefixOfModel(m.id);
        const entry = provider ? entries.get(provider) : undefined;
        if (!entry || entry.expiresAt <= now) return { exhausted: false };
        if (earliest === undefined || entry.expiresAt < earliest) {
          earliest = entry.expiresAt;
          reason = entry.reason;
        }
      }
      return { exhausted: true, ...(earliest !== undefined ? { resetsAt: earliest } : {}), ...(reason ? { reason } : {}) };
    },
    clear() {
      entries.clear();
    },
  };
}
