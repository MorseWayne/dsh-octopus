export type RoleMemoryMode = 'inherit' | 'enabled' | 'disabled';

export interface RoleProfile {
  profileId: string;
  revision: number;
  name: string;
  purpose: string;
  responsibilities: string[];
  outputContract?: string;
  memoryMode: RoleMemoryMode;
  enabled: boolean;
}

export const ROLE_MEMORY_MODES = Object.freeze(['inherit', 'enabled', 'disabled'] as const);
export const MAX_ROLE_PROFILES = 64;
export const MAX_ROLE_RESPONSIBILITIES = 16;
export const ROLE_PROFILE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

const UNSAFE_TEXT = /[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${path}: must be a plain object`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) throw new TypeError(`${path}: must be a plain object`);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || UNSAFE_KEYS.has(key)) throw new TypeError(`${path}: unsafe key`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError(`${path}.${key}: must be an own data property`);
    result[key] = descriptor.value;
  }
  return result;
}

function text(value: unknown, limit: number, path: string): string {
  if (typeof value !== 'string' || UNSAFE_TEXT.test(value)) throw new TypeError(`${path}: must be single-line text`);
  const trimmed = value.trim();
  if (!trimmed || [...trimmed].length > limit) throw new TypeError(`${path}: must have 1-${limit} Unicode code points`);
  return trimmed;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${path}: must be a boolean`);
  return value;
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_ROLE_RESPONSIBILITIES) {
    throw new TypeError(`${path}: must contain at most ${MAX_ROLE_RESPONSIBILITIES} rows`);
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) throw new TypeError(`${path}: sparse arrays are not allowed`);
  return Array.from(value);
}

export function parseRoleProfile(value: unknown, path = 'routing.profiles.profile'): RoleProfile {
  const row = object(value, path);
  const allowed = ['profileId', 'revision', 'name', 'purpose', 'responsibilities', 'outputContract', 'memoryMode', 'enabled'];
  for (const key of Object.keys(row)) if (!allowed.includes(key)) throw new TypeError(`${path}.${key}: unknown field`);
  const profileId = text(row.profileId, 64, `${path}.profileId`);
  if (!ROLE_PROFILE_ID_RE.test(profileId)) throw new TypeError(`${path}.profileId: invalid profile ID`);
  const revisionValue = row.revision === undefined ? 1 : row.revision;
  if (typeof revisionValue !== 'number' || !Number.isSafeInteger(revisionValue) || revisionValue < 1 || revisionValue > 1_000_000) throw new TypeError(`${path}.revision: invalid revision`);
  const revision = revisionValue;
  const responsibilities = list(row.responsibilities, `${path}.responsibilities`).map((item, index) =>
    text(item, 120, `${path}.responsibilities[${index}]`));
  if (!responsibilities.length) throw new TypeError(`${path}.responsibilities: must contain at least one row`);
  if (!ROLE_MEMORY_MODES.includes(row.memoryMode as RoleMemoryMode)) throw new TypeError(`${path}.memoryMode: expected ${ROLE_MEMORY_MODES.join(', ')}`);
  return {
    profileId,
    revision,
    name: text(row.name, 80, `${path}.name`),
    purpose: text(row.purpose, 500, `${path}.purpose`),
    responsibilities,
    ...(row.outputContract === undefined ? {} : { outputContract: text(row.outputContract, 2000, `${path}.outputContract`) }),
    memoryMode: row.memoryMode as RoleMemoryMode,
    enabled: boolean(row.enabled, `${path}.enabled`),
  };
}

export function parseRoleProfiles(value: unknown, path = 'routing.profiles'): Record<string, RoleProfile> {
  const source = object(value, path);
  const entries = Object.keys(source).sort();
  if (entries.length > MAX_ROLE_PROFILES) throw new TypeError(`${path}: must contain at most ${MAX_ROLE_PROFILES} profiles`);
  const profiles: Record<string, RoleProfile> = {};
  for (const id of entries) {
    if (!ROLE_PROFILE_ID_RE.test(id)) throw new TypeError(`${path}.${id}: invalid profile ID`);
    const profile = parseRoleProfile(source[id], `${path}.${id}`);
    if (profile.profileId !== id) throw new TypeError(`${path}.${id}.profileId: must match the map key`);
    profiles[id] = profile;
  }
  return profiles;
}

export function resolveRoleProfile(
  profiles: Readonly<Record<string, RoleProfile>> | undefined,
  explicitId: string | undefined,
  boundId: string | undefined,
): RoleProfile | undefined {
  const id = explicitId ?? boundId;
  if (!id) return undefined;
  const profile = profiles?.[id];
  if (!profile || !profile.enabled) return undefined;
  return profile;
}

export function roleProfilePrompt(profile: RoleProfile): string {
  return [
    `[Role profile: ${profile.profileId} · revision ${profile.revision}]`,
    `Role name: ${profile.name}`,
    `Purpose: ${profile.purpose}`,
    'Responsibilities:',
    ...profile.responsibilities.map(item => `- ${item}`),
    ...(profile.outputContract ? [`Output contract: ${profile.outputContract}`] : []),
    profile.memoryMode === 'disabled'
      ? 'Memory policy: do not use Mnemon memory tools for this task.'
      : profile.memoryMode === 'enabled'
        ? 'Memory policy: use available Mnemon read-only tools when prior project experience is relevant. Do not write memory from this worker.'
        : 'Memory policy: follow the existing Mnemon read-only policy. Do not write memory from this worker.',
  ].join('\n');
}
