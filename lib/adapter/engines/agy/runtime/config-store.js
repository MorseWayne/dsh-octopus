import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizePersistedConfigObject, validateConfigPatchInput } from "../../../../core/agy-config.js";
import { sanitizeDiagnosticText } from "../../../../core/agy-sanitize.js";
const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
export function resolveConfigStorePath(explicitPath) {
    const candidate = explicitPath?.trim() || process.env.DSH_AGY_ACP_CONFIG_PATH?.trim() || '';
    if (candidate) {
        if (CONTROL_CHAR_RE.test(candidate)) {
            throw new Error('Invalid config store path');
        }
        return path.resolve(candidate);
    }
    return path.join(os.homedir(), '.dsh', 'agy-acp', 'config.json');
}
/**
 * Atomic, whitelist-enforced JSON persistence for user-editable runtime overrides.
 * Never persists sensitive host-only settings (`accounts`, `credentialSlotDir`, `permissionMode`).
 */
export class ConfigStore {
    filePath;
    persisted = {};
    loaded = false;
    log;
    constructor(opts = {}) {
        this.log = opts.log;
        let resolved;
        try {
            resolved = resolveConfigStorePath(opts.filePath);
        }
        catch {
            this.log?.('invalid DSH_AGY_ACP_CONFIG_PATH ignored; using default config path');
            resolved = path.join(os.homedir(), '.dsh', 'agy-acp', 'config.json');
        }
        this.filePath = resolved;
    }
    get hasPersistedOverrides() {
        return Object.keys(this.persisted).length > 0;
    }
    load() {
        this.loaded = true;
        let stat;
        try {
            stat = statSync(this.filePath);
        }
        catch (err) {
            const code = err?.code;
            if (code !== 'ENOENT') {
                this.log?.(`config store stat warning: ${sanitizeDiagnosticText(String(err), 160)}`);
            }
            this.persisted = {};
            return { patch: {}, exists: false };
        }
        if (!stat.isFile()) {
            this.log?.('config store path is not a regular file; falling back to defaults');
            this.persisted = {};
            return { patch: {}, exists: false };
        }
        if (stat.size > MAX_CONFIG_FILE_BYTES) {
            this.log?.(`config store exceeds ${MAX_CONFIG_FILE_BYTES} bytes; falling back to defaults`);
            this.persisted = {};
            return { patch: {}, exists: false };
        }
        try {
            const raw = readFileSync(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                this.log?.('config store root is not a JSON object; falling back to defaults');
                this.persisted = {};
                return { patch: {}, exists: false };
            }
            const root = parsed;
            const configNode = Object.hasOwn(root, 'config') && root.config && typeof root.config === 'object' && !Array.isArray(root.config)
                ? root.config
                : root;
            const patch = sanitizePersistedConfigObject(configNode);
            this.persisted = patch;
            return { patch: { ...patch }, exists: Object.keys(patch).length > 0 };
        }
        catch (err) {
            this.log?.(`config store parse warning: ${sanitizeDiagnosticText(String(err), 160)}`);
            this.persisted = {};
            return { patch: {}, exists: false };
        }
    }
    savePatch(patch) {
        if (!this.loaded) {
            this.load();
        }
        const checked = validateConfigPatchInput(patch);
        if (!checked.ok) {
            throw new Error(checked.error);
        }
        const nextPersisted = { ...this.persisted, ...checked.patch };
        const dir = path.dirname(this.filePath);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmpPath = path.join(dir, `.config.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
        const payload = JSON.stringify({ version: 1, config: nextPersisted }, null, 2) + '\n';
        if (Buffer.byteLength(payload) > MAX_CONFIG_FILE_BYTES)
            throw new Error('配置内容过大，无法持久化');
        try {
            writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            renameSync(tmpPath, this.filePath);
        }
        catch (err) {
            try {
                rmSync(tmpPath, { force: true });
            }
            catch {
                // ignore cleanup failure
            }
            throw err;
        }
        // Commit in-memory state ONLY after atomic rename succeeds.
        this.persisted = nextPersisted;
        return { ...this.persisted };
    }
    reset() {
        rmSync(this.filePath, { force: true });
        this.persisted = {};
        this.loaded = true;
    }
}
//# sourceMappingURL=config-store.js.map