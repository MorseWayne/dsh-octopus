import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loginModel } from '../../../core/opencode-login.ts';

export const DEFAULT_OPENCODE_AUTH_COOLDOWN_MS = 10 * 60_000;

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
 * Safely reads the non-secret top-level `model` preference from `$XDG_CONFIG_HOME/opencode/opencode.json`
 * (or `~/.config/opencode/opencode.json`), if configured by the user.
 */
export function readConfiguredOpenCodeDefaultModel(configHome?: string): string | undefined {
  const base =
    configHome?.trim() ||
    process.env.XDG_CONFIG_HOME?.trim() ||
    join(homedir(), '.config');
  try {
    const raw = readFileSync(join(base, 'opencode', 'opencode.json'), 'utf8');
    if (raw.length > 256 * 1024) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidate = typeof parsed?.model === 'string' ? parsed.model.trim() : undefined;
    return candidate && loginModel(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export interface OpenCodeAuthCooldown {
  recordAuthFailure(modelOrProvider: string | undefined, now?: number): string | undefined;
  recordSuccess(modelOrProvider: string | undefined): void;
  isCooledDown(modelOrProvider: string | undefined, now?: number): boolean;
  cooledDownProviders(now?: number): string[];
  filterHealthyModels<T extends { readonly id: string }>(models: readonly T[], now?: number): T[];
  clear(): void;
}

/**
 * Lightweight in-memory provider auth cooldown so automatic routing stops picking
 * OpenCode providers whose stored credentials recently returned 401/403/API_KEY_INVALID,
 * while healthy providers remain immediately usable.
 */
export function createOpenCodeAuthCooldown(
  ttlMs = DEFAULT_OPENCODE_AUTH_COOLDOWN_MS,
): OpenCodeAuthCooldown {
  const until = new Map<string, number>();

  const prune = (now: number) => {
    for (const [provider, expiresAt] of until) {
      if (expiresAt <= now) until.delete(provider);
    }
  };

  return {
    recordAuthFailure(modelOrProvider, now = Date.now()) {
      const provider = providerPrefixOfModel(modelOrProvider);
      if (!provider) return undefined;
      until.set(provider, now + ttlMs);
      return provider;
    },
    recordSuccess(modelOrProvider) {
      const provider = providerPrefixOfModel(modelOrProvider);
      if (provider) until.delete(provider);
    },
    isCooledDown(modelOrProvider, now = Date.now()) {
      prune(now);
      const provider = providerPrefixOfModel(modelOrProvider);
      if (!provider) return false;
      const expiresAt = until.get(provider);
      return expiresAt !== undefined && expiresAt > now;
    },
    cooledDownProviders(now = Date.now()) {
      prune(now);
      return [...until.keys()].sort();
    },
    filterHealthyModels<T extends { readonly id: string }>(models: readonly T[], now = Date.now()): T[] {
      prune(now);
      if (!until.size || !models.length) return [...models];
      const healthy = models.filter(m => {
        const provider = providerPrefixOfModel(m.id);
        return !provider || !until.has(provider);
      });
      // Never collapse to an empty catalog if every discovered provider is in cooldown.
      return healthy.length ? healthy : [...models];
    },
    clear() {
      until.clear();
    },
  };
}
