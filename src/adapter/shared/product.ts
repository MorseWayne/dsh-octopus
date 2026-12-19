import pkg from '../../../package.json' with { type: 'json' };

export const OCTOPUS_VERSION = pkg.version;
export const OCTOPUS_CLIENT_INFO = { name: pkg.name, version: OCTOPUS_VERSION } as const;
export const CODEX_CLIENT_INFO = { ...OCTOPUS_CLIENT_INFO, title: 'DSH Octopus' } as const;
