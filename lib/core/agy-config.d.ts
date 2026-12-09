import { type PersistedConfigPatch, type PluginConfig } from './agy-types.ts';
export declare const SESSION_IDLE_TTL_MIN_MS = 60000;
export declare const SESSION_IDLE_TTL_MAX_MS = 86400000;
export declare const REQUEST_TIMEOUT_MIN_MS = 10000;
export declare const REQUEST_TIMEOUT_MAX_MS = 3600000;
export declare const MAX_CONFIG_STRING_LEN = 2048;
/** Strict validation for HTTP `POST /plugins/agy-acp/config` payloads. */
export declare function validateConfigPatchInput(body: Record<string, unknown>): {
    ok: true;
    patch: PersistedConfigPatch;
} | {
    ok: false;
    error: string;
};
/** Resilient field-by-field sanitization when loading persisted JSON from disk. */
export declare function sanitizePersistedConfigObject(raw: Record<string, unknown>): PersistedConfigPatch;
export declare function resolveConfig(raw?: Record<string, unknown>): PluginConfig;
