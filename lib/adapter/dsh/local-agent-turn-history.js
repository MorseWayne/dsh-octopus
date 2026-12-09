import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const MAX_RETAINED_TURNS = 32;
export function writePrivateJson(path, data) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
        renameSync(temp, path);
    }
    finally {
        rmSync(temp, { force: true });
    }
}
export function persistenceWarning(message, error) {
    const code = error?.code;
    return `${message}${code ? ` (${code})` : ''}.`;
}
/** Full answers are written once and read on demand, independently of UI snapshots. */
export class LocalAgentTurnHistory {
    runId;
    dir;
    refs = new Map();
    // Used only without a backing store or if a write failed.
    volatile = new Map();
    // Paging sequentially through one answer must not parse its JSON for every page.
    cached;
    constructor(runId, storagePath, refs) {
        this.runId = runId;
        // Legacy/imported run ids are not necessarily safe path components.
        this.dir = storagePath ? join(`${storagePath}.turns`, createHash('sha256').update(runId).digest('hex')) : undefined;
        if (Array.isArray(refs)) {
            for (const ref of refs.slice(-MAX_RETAINED_TURNS)) {
                if (!ref || !Number.isSafeInteger(ref.turn) || ref.turn < 1 ||
                    (ref.status !== 'completed' && ref.status !== 'failed' && ref.status !== 'killed'))
                    continue;
                this.refs.set(ref.turn, {
                    turn: ref.turn, status: ref.status,
                    ...(typeof ref.persistenceWarning === 'string' ? { persistenceWarning: ref.persistenceWarning } : {}),
                });
            }
        }
    }
    index() { return [...this.refs.values()]; }
    // A crash can leave the atomic turn file committed while the run index still
    // says "running". Only reconcile the exact admitted turn, never guess from logs.
    recoverCommitted(turn) {
        if (!this.dir)
            return undefined;
        try {
            const result = this.readFile(turn);
            this.remember({ turn, status: result.status });
            return result;
        }
        catch (err) {
            if (err.code !== 'ENOENT')
                console.warn(persistenceWarning('Cannot recover the turn result', err));
            return undefined;
        }
    }
    readFile(turn) {
        const data = JSON.parse(readFileSync(join(this.dir, `${turn}.json`), 'utf8'));
        if (data?.runId !== this.runId || data.turn !== turn || !['completed', 'failed', 'killed'].includes(data.status) ||
            (data.response !== undefined && typeof data.response !== 'string') ||
            (data.error !== undefined && typeof data.error !== 'string'))
            throw new Error('Invalid turn result');
        return { runId: this.runId, turn, status: data.status,
            ...(data.evidence ? { evidence: data.evidence } : {}),
            ...(typeof data.routeSummary === 'string' ? { routeSummary: data.routeSummary } : {}),
            ...(typeof data.accountId === 'string' ? { accountId: data.accountId } : {}),
            ...(data.response !== undefined ? { response: data.response } : {}), ...(data.error !== undefined ? { error: data.error } : {}) };
    }
    save(result) {
        const { turn, status } = result;
        const ref = { turn, status };
        if (this.dir) {
            try {
                writePrivateJson(join(this.dir, `${turn}.json`), result);
            }
            catch (err) {
                ref.persistenceWarning = persistenceWarning('Could not persist the full turn result', err);
                console.warn(ref.persistenceWarning);
            }
        }
        const saved = { ...result, ...ref };
        if (!this.dir || ref.persistenceWarning)
            this.volatile.set(turn, saved);
        this.remember(ref);
        return { ...saved };
    }
    remember(ref) {
        this.refs.set(ref.turn, ref);
        if (this.refs.size > MAX_RETAINED_TURNS) {
            const oldest = this.refs.keys().next().value;
            this.refs.delete(oldest);
            this.volatile.delete(oldest);
            if (this.cached?.turn === oldest)
                this.cached = undefined;
            if (this.dir)
                this.remove(join(this.dir, `${oldest}.json`));
        }
    }
    get(turn) {
        const ref = this.refs.get(turn);
        if (!ref)
            return undefined;
        const inMemory = this.volatile.get(turn) ?? (this.cached?.turn === turn ? this.cached : undefined);
        if (inMemory)
            return { ...inMemory };
        const metadata = { runId: this.runId, ...ref };
        // A previous process could not persist this result; do not substitute UI text.
        if (!this.dir || ref.persistenceWarning)
            return metadata;
        try {
            const data = this.readFile(turn);
            if (data.status !== ref.status)
                throw new Error('Turn status does not match index');
            this.cached = data;
            return { ...this.cached };
        }
        catch (err) {
            return { ...metadata, persistenceWarning: persistenceWarning('Could not read the saved turn result', err) };
        }
    }
    discard() { if (this.dir)
        this.remove(this.dir); }
    remove(path) {
        try {
            rmSync(path, { recursive: true, force: true });
        }
        catch (err) {
            console.warn(persistenceWarning('Could not remove expired turn data', err));
        }
    }
}
//# sourceMappingURL=local-agent-turn-history.js.map