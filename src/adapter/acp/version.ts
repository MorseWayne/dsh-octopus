export interface SemverTuple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/**
 * Parses leading `major.minor.patch` numeric components from a CLI version string
 * (e.g. `"2.5.1"`, `"v2.6.0-beta.1"`). Returns undefined if invalid.
 */
export function parseSemver(version: unknown): SemverTuple | undefined {
  if (typeof version !== 'string') return undefined;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Checks whether an advertised CLI version meets a minimum supported floor.
 * Replaces brittle exact-version / ELF SHA-256 locks so minor upgrades work seamlessly.
 */
export function meetsMinimumVersion(version: unknown, minimumVersion: string): boolean {
  const actual = parseSemver(version);
  const floor = parseSemver(minimumVersion);
  if (!actual || !floor) return false;
  return compareSemver(actual, floor) >= 0;
}

export const OPENCODE_MINIMUM_VERSION = '2.0.0';
