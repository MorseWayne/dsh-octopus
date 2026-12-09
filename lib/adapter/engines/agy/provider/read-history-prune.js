import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { unknownEditReceipt } from "../../../../core/agy-mirror-presentation.js";
import { MIRROR_TOOL_NAME, PROVIDER_ID } from "../../../../core/agy-types.js";
import { decodeMirrorCallId, encodeMirrorCallId } from "./run-store.js";
const LIMIT = 2048;
// Cold history is indexed on demand, never at load or from a publishing observer.
const PAGE = 64;
const SCAN_PER_STEP = 1024;
const REPLACE_PER_STEP = 16;
const CATEGORIES = {
    read: {
        keep: 20,
        head: 768,
        tail: 256,
        stamps: { 1: '[AGY read history v1; sha256=', 2: '[AGY read history v2; sha256=' },
    },
    command: {
        keep: 12,
        head: 512,
        tail: 512,
        stamps: { 1: '[AGY command history v1; sha256=', 2: '[AGY command history v2; sha256=' },
    },
};
// Exact default transform of alpha.4's dsh-compaction-tool-result-pruner.
// This is not a parser for arbitrary "middle pruned" strings.
const HOST_LIMIT = 8192, HOST_HEAD = 4096, HOST_TAIL = 1024;
const HOST_MARK = '\n\n[... tool result middle pruned ...]\n\n';
function obj(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}
function seq(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}
function sessionOf(value) {
    const s = obj(value);
    if (!s || !seq(s.seq) || !seq(s.inheritedEventCount) || s.inheritedEventCount > s.seq || typeof s.readEvents !== 'function' || typeof s.deriveEventMessage !== 'function' ||
        typeof s.append !== 'function' || !('currentBatchPublication' in s) || !seq(obj(s.surface)?.contentGeneration))
        return;
    return value;
}
function sourceOf(e) {
    const s = e.sourceEventSeqs;
    return s?.length === 1 && seq(s[0]) && s[0] < e.seq ? s[0] : undefined;
}
function singleReplacement(e) {
    const op = e.surfaceOp, source = sourceOf(e);
    return op && typeof op === 'object' && op.op === 'replace' && op.startSeq === source && op.endSeq === source ? source : undefined;
}
function matchResult(e, expected) {
    const msg = obj(e.data.message), meta = obj(e.data.meta), src = obj(msg?.source);
    if (e.type !== 'tool/result' || e.data.error !== undefined || !msg || msg.role !== 'tool' ||
        (msg.isError !== undefined && msg.isError !== false) || !Array.isArray(msg.content) ||
        typeof msg.id !== 'string' || !msg.id || typeof msg.toolCallId !== 'string' || !msg.toolCallId || src?.kind !== 'tool' || src.callId !== msg.toolCallId)
        return;
    if (expected === 'mcp-bash' || (expected === undefined && meta?.tool === undefined)) {
        if (decodeMirrorCallId(msg.toolCallId) === null)
            return;
        if (meta && (meta.tool !== undefined || meta.isError === true || meta.stopped === true || meta.signal !== undefined ||
            (meta.exitCode !== undefined && meta.exitCode !== 0)))
            return;
        return { msg, origin: 'mcp-bash', category: 'command' };
    }
    if (!meta || meta.isError !== false || meta.stopped === true || meta.signal !== undefined ||
        (meta.exitCode !== undefined && meta.exitCode !== 0))
        return;
    if (meta.tool === 'read_file' && (expected === undefined || expected === 'mirror-read' || expected === 'mirror-pending')) {
        return { msg, origin: 'mirror-read', category: 'read' };
    }
    if (meta.tool === 'run_command' && (expected === undefined || expected === 'mirror-command' || expected === 'mirror-pending')) {
        return { msg, origin: 'mirror-command', category: 'command' };
    }
    return;
}
function classifyCall(id, name, args) {
    if (typeof id !== 'string')
        return;
    if (name === MIRROR_TOOL_NAME) {
        if (typeof args !== 'string')
            return;
        try {
            const a = obj(JSON.parse(args));
            // A pending ACP frame can have the placeholder name 'tool'. Only the final
            // receipt can authenticate read_file or run_command. Never classify actual MCP by its ID.
            if (!a || typeof a.run !== 'string' || !a.run || !seq(a.step) || id !== encodeMirrorCallId(a.run, a.step))
                return;
            if (a.tool === 'read_file')
                return 'mirror-read';
            if (a.tool === 'run_command')
                return 'mirror-command';
            if (a.tool === undefined || a.tool === 'tool')
                return 'mirror-pending';
            return;
        }
        catch {
            return;
        }
    }
    if (name === 'bash' && decodeMirrorCallId(id) !== null)
        return 'mcp-bash';
    return;
}
function compatibleCall(expected, actual) {
    if (expected === 'mcp-bash' || actual === 'mcp-bash')
        return expected === actual ? 'mcp-bash' : undefined;
    if (expected === 'mirror-pending')
        return actual;
    if (actual === 'mirror-pending')
        return expected;
    return expected === actual ? expected : undefined;
}
function textOf(message) {
    // Native mirror.render emits exactly one text block. Never concatenate
    // blocks: an invented separator would no longer be the recorded result.
    if (!Array.isArray(message.content) || message.content.length !== 1)
        return;
    const block = obj(message.content[0]);
    return block?.type === 'text' && typeof block.text === 'string' ? block.text : undefined;
}
function overLimit(text, limit = LIMIT) {
    if (text.length <= limit)
        return false;
    if (text.length > 2 * limit)
        return true;
    let count = 0;
    for (const _ of text)
        if (++count > limit)
            return true;
    return false;
}
const headOf = (text, n) => Array.from(text.slice(0, 2 * n)).slice(0, n).join('');
const tailOf = (text, n) => Array.from(text.slice(-2 * n)).slice(-n).join('');
// Default alpha.4 token-meter: one text block, including role and block framing.
const hostTextPrice = (text) => Math.ceil(text.length / 4) + 8;
function possibleHostText(text) {
    return text.length >= HOST_HEAD + HOST_MARK.length + HOST_TAIL &&
        text.length <= 2 * (HOST_HEAD + HOST_TAIL) + HOST_MARK.length && text.includes(HOST_MARK, HOST_HEAD);
}
function digest(text) { return createHash('sha256').update(text, 'utf16le').digest('hex'); }
function excerpt(text, original, hash, category, version) {
    const spec = CATEGORIES[category];
    // Bound the work independent of payload size, without splitting surrogate pairs.
    const head = headOf(text, spec.head), tail = tailOf(text, spec.tail);
    // Bridge digests may clip the middle again. Keep the locator before even a multibyte head.
    const scope = version === 2 ? 'recover host-retained text only with' : 'recover with';
    return `${spec.stamps[version]}${hash}; ${scope} agy_read_history({"seq":${original}}). If on demand: dsh_call_tool({"name":"agy_read_history","arguments":{"seq":${original}}}).]\n${head}\n[… middle omitted …]\n${tail}`;
}
function fingerprint(msg, category, version) {
    const text = textOf(msg);
    if (!text || text.length > 2 * LIMIT)
        return;
    // A prefix is not authority. Lookup also verifies the prune event, exact source and entire excerpt.
    const prefix = CATEGORIES[category].stamps[version];
    if (!text.startsWith(prefix))
        return;
    const hash = text.slice(prefix.length, prefix.length + 64);
    return /^[0-9a-f]{64}$/u.test(hash) ? hash : undefined;
}
const indices = new WeakMap();
const pruning = new WeakSet();
function indexOf(s) {
    let i = indices.get(s);
    if (!i) {
        i = { cursor: 0, inherited: s.inheritedEventCount, locked: false, nodes: new Map(), recent: { read: [], command: [] }, older: new Set(), receipts: new Map(), rebuild: false };
        indices.set(s, i);
    }
    return i;
}
function track(i, at, category) {
    const bucket = i.recent[category];
    bucket.push(at);
    if (bucket.length > CATEGORIES[category].keep) {
        const old = bucket.shift();
        if (i.nodes.get(old)?.large)
            i.older.add(old);
    }
}
function fold(i, e, justCommitted = false) {
    const data = e.data;
    const d = i.step;
    const price = i.priced;
    i.priced = undefined;
    if (e.type === 'compaction/start')
        i.locked = true;
    if (e.type === 'compaction/end' || e.type === 'session/end-seed')
        i.locked = false;
    if (e.type === 'step/start' || e.type === 'step/end' || e.type === 'turn/end' || e.type === 'session/end-seed')
        i.step = undefined;
    if (e.type === 'compaction/prune') {
        const range = obj(data.shadowedRange), ids = data.shadowedSeqs;
        if (seq(range?.start) && range.start === range.end && Array.isArray(ids) && ids.length === 1 && ids[0] === range.start && seq(data.shadowedTokenCount)) {
            i.priced = { at: e.seq, original: range.start, price: data.shadowedTokenCount };
        }
    }
    // A foreign replace can hide either end of a pair, or spans with non-monotone
    // seqs. Reconcile from surface positions, never numerical range arithmetic.
    if (e.surfaceOp && e.surfaceOp !== 'append') {
        const from = singleReplacement(e), prior = from === undefined ? undefined : i.nodes.get(from);
        const matched = prior ? matchResult(e, prior.origin) : undefined;
        if (from !== undefined && prior && matched) {
            // Count the existing result in its surface position. By default a foreign
            // replacement is ineligible; only the first exact host edge can qualify.
            const node = { original: prior.original, assistant: prior.assistant, origin: prior.origin, category: prior.category, large: false };
            i.nodes.set(e.seq, node);
            if ((from === prior.original || prior.host) && (from >= i.inherited || e.seq < i.inherited) && price?.original === from && price.at === e.seq - 1) {
                const version = prior.host ? 2 : 1, hash = fingerprint(matched.msg, prior.category, version);
                const retained = textOf(matched.msg);
                if (hash !== undefined && (!prior.host || price.price === prior.host.retainedPrice)) {
                    i.receipts.set(from, { replacement: e.seq, hash, origin: prior.origin, category: prior.category, host: prior.host, validated: justCommitted || undefined });
                }
                else if (from === prior.original && retained !== undefined && possibleHostText(retained)) {
                    // Cheap structural candidate. Defer exact A/B comparison until this
                    // node actually ages out or its persisted v2 receipt is requested.
                    node.host = { origin: from, price: price.price, retainedPrice: hostTextPrice(retained) };
                    node.large = e.seq >= i.inherited;
                }
            }
        }
        if (justCommitted && from !== undefined) {
            i.older.delete(from);
            i.nodes.delete(from);
        }
        else
            i.rebuild = true;
        return;
    }
    if (e.type === 'assistant/message') {
        i.step = undefined;
        const msg = obj(data.message), src = obj(msg?.source);
        if (e.surfaceOp !== 'append' || data.interrupted !== undefined || msg?.role !== 'assistant' || src?.kind !== 'model' ||
            src.provider !== PROVIDER_ID || !Array.isArray(msg.content) || !seq(data.turn) || !seq(data.step))
            return;
        const ids = new Map(), seen = new Set();
        for (const raw of msg.content) {
            const b = obj(raw);
            if (b?.type !== 'tool-call' || typeof b.id !== 'string')
                continue;
            if (seen.has(b.id))
                ids.delete(b.id);
            else {
                const kind = classifyCall(b.id, b.name, b.arguments);
                if (kind)
                    ids.set(b.id, kind);
            }
            seen.add(b.id);
        }
        if (ids.size)
            i.step = { assistant: e.seq, turn: data.turn, step: data.step, ids, dispatched: new Map() };
    }
    else if (d && data.turn === d.turn && data.step === d.step) {
        if (e.type === 'tool/call' && typeof data.callId === 'string') {
            const expected = d.ids.get(data.callId);
            const actual = classifyCall(data.callId, data.name, data.arguments);
            const narrowed = expected && actual ? compatibleCall(expected, actual) : undefined;
            if (narrowed) {
                d.ids.delete(data.callId);
                d.dispatched.set(e.seq, { id: data.callId, kind: narrowed });
            }
        }
        else if (e.type === 'tool/result' && e.surfaceOp === 'append') {
            const source = sourceOf(e);
            if (source === undefined)
                return;
            const call = d.dispatched.get(source);
            d.dispatched.delete(source);
            const matched = call ? matchResult(e, call.kind) : undefined;
            if (matched && call && matched.msg.toolCallId === call.id) {
                const text = textOf(matched.msg);
                if (text !== undefined && unknownEditReceipt(text))
                    return;
                i.nodes.set(e.seq, {
                    original: e.seq,
                    assistant: d.assistant,
                    origin: matched.origin,
                    category: matched.category,
                    large: e.seq >= i.inherited && overLimit(text ?? ''),
                });
                if (!i.rebuild)
                    track(i, e.seq, matched.category);
            }
        }
    }
}
async function advance(s, i, end, permitted) {
    while (i.cursor < end && (!permitted || permitted())) {
        if (!i.syncing) {
            const start = i.cursor, stop = Math.min(end, start + PAGE);
            i.syncing = (async () => {
                const events = await s.readEvents(start, stop);
                if (events.length !== stop - start || events.some((e, n) => e.seq !== start + n))
                    throw new Error('Incomplete AGY history index page');
                for (const event of events) {
                    fold(i, event);
                    i.cursor++;
                }
            })().finally(() => { i.syncing = undefined; });
        }
        await i.syncing;
    }
}
function rebuild(s, i) {
    const surface = s.surface.nodes, visible = new Set(surface), previous = i.nodes;
    i.nodes = new Map();
    i.recent = { read: [], command: [] };
    i.older.clear();
    for (const at of surface) {
        const entry = previous.get(at);
        if (entry && visible.has(entry.assistant)) {
            i.nodes.set(at, entry);
            track(i, at, entry.category);
        }
    }
    i.rebuild = false;
}
async function get(s, at) {
    const [e] = await s.readEvents(at, at + 1);
    return e?.seq === at ? e : undefined;
}
// Everything except the text itself must be preserved: turn/step, meta (never a
// text source), message identity/source/error, and any extra text-block fields.
function rewrittenData(data, msg, text) {
    return { ...data, message: { ...msg, content: [{ ...msg.content[0], text }] } };
}
async function verifyHostEdge(s, retained, edge, text, origin) {
    if (singleReplacement(retained) !== edge.origin || !possibleHostText(text) || edge.retainedPrice !== hostTextPrice(text))
        return false;
    const a = await get(s, edge.origin), matched = a && matchResult(a, origin);
    if (!a || a.surfaceOp !== 'append' || !matched)
        return false;
    const msg = matched.msg;
    const original = textOf(msg);
    if (original === undefined || unknownEditReceipt(original) || !overLimit(original, HOST_LIMIT) || edge.price !== hostTextPrice(original))
        return false;
    // A projected or rich source is not an exact original one-text rewrite.
    const projected = s.deriveEventMessage(a);
    if (msg !== projected && !isDeepStrictEqual(msg, projected))
        return false;
    return text === headOf(original, HOST_HEAD) + HOST_MARK + tailOf(original, HOST_TAIL) &&
        isDeepStrictEqual(rewrittenData(a.data, msg, text), retained.data);
}
/** Call only for the admitted active agent at pre-step, outside session publication.
 * canCommit rechecks the caller's live tool/bridge policy immediately before append. */
export async function pruneAgyReadHistory(session, meter, signal, canCommit = () => true) {
    const s = sessionOf(session);
    if (!s || typeof meter?.estimateMessage !== 'function' || signal?.aborted || !canCommit() || s.currentBatchPublication !== undefined || pruning.has(s))
        return 0;
    pruning.add(s);
    try {
        const i = indexOf(s), end = s.seq;
        await advance(s, i, Math.min(end, i.cursor + SCAN_PER_STEP), () => !signal?.aborted && canCommit());
        if (i.cursor !== end || s.seq !== end || i.locked || i.priced || signal?.aborted || !canCommit())
            return 0;
        if (i.rebuild)
            rebuild(s, i);
        const inputs = [];
        const generation = s.surface.contentGeneration;
        let inspected = 0;
        for (const at of i.older) {
            if (inspected++ >= REPLACE_PER_STEP)
                break;
            const node = i.nodes.get(at);
            if (!node) {
                i.older.delete(at);
                continue;
            }
            const e = await get(s, at);
            if (signal?.aborted || !canCommit() || s.seq !== end || generation !== s.surface.contentGeneration)
                return 0;
            const matched = e && matchResult(e, node.origin), raw = matched?.msg, projected = e && obj(s.deriveEventMessage(e));
            const text = projected && Array.isArray(projected.content) ? textOf(projected) : undefined;
            if (!e || !raw || !projected || text === undefined || !overLimit(text) ||
                (raw !== projected && !isDeepStrictEqual(raw, projected))) {
                i.older.delete(at);
                continue;
            }
            const host = node.host;
            if (host) {
                const exact = await verifyHostEdge(s, e, host, text, node.origin);
                if (signal?.aborted || !canCommit() || s.seq !== end || generation !== s.surface.contentGeneration)
                    return 0;
                if (!exact) {
                    i.older.delete(at);
                    node.large = false;
                    continue;
                }
            }
            const price = meter.estimateMessage(projected);
            if (!seq(price))
                return 0;
            if (host && price !== host.retainedPrice) {
                i.older.delete(at);
                continue;
            }
            inputs.push(['compaction/prune', { shadowedRange: { start: at, end: at }, shadowedSeqs: [at], shadowedTokenCount: price }], ['tool/result', rewrittenData(e.data, raw, excerpt(text, at, digest(text), node.category, host ? 2 : 1)),
                { surfaceOp: { op: 'replace', startSeq: at, endSeq: at }, sourceEventSeqs: [at] }]);
        }
        // No await between the final policy/TOCTOU checks and the atomic batch. A
        // validation failure cannot strand a price or expose an intermediate surface.
        if (!inputs.length || signal?.aborted || !canCommit() || s.currentBatchPublication !== undefined ||
            s.seq !== end || generation !== s.surface.contentGeneration || i.cursor !== end)
            return 0;
        const landed = s.append(inputs);
        for (const e of landed) {
            fold(i, e, true);
            i.cursor++;
        }
        return landed.length / 2;
    }
    finally {
        pruning.delete(s);
    }
}
/** Exact body at issuance, never meta.output, an arbitrary event, or current disk.
 * A fork uses only records already in its own inherited prefix + local suffix. */
export async function readAgyReadHistory(session, original, signal) {
    const s = sessionOf(session);
    if (!s || !seq(original) || original >= s.seq || signal?.aborted)
        return;
    const i = indexOf(s);
    if (!i.receipts.has(original)) {
        // Most bad guesses can be rejected without warming a cold log at all.
        // Once shadowed, a node seq can never rejoin the surface at that seq.
        if (i.cursor === s.seq || s.surface.nodes.includes(original))
            return;
        const e = await get(s, original), c = e && sourceOf(e);
        if (signal?.aborted || !e || c === undefined)
            return;
        if (e.surfaceOp === 'append') {
            const call = await get(s, c);
            const kind = call && call.type === 'tool/call' && call.data.turn === e.data.turn && call.data.step === e.data.step
                ? classifyCall(call.data.callId, call.data.name, call.data.arguments) : undefined;
            const matched = kind ? matchResult(e, kind) : undefined;
            if (signal?.aborted || !call || !matched || call.data.callId !== matched.msg.toolCallId || !overLimit(textOf(matched.msg) ?? ''))
                return;
        }
        else {
            const matched = matchResult(e);
            if (singleReplacement(e) !== c || !matched || !possibleHostText(textOf(matched.msg) ?? ''))
                return;
        }
        await advance(s, i, s.seq, () => !signal?.aborted);
    }
    const receipt = i.receipts.get(original);
    if (!receipt || signal?.aborted)
        return;
    const [e, emitted] = await Promise.all([get(s, original), get(s, receipt.replacement)]);
    const raw = e && matchResult(e, receipt.origin)?.msg, rep = emitted && matchResult(emitted, receipt.origin)?.msg;
    if (signal?.aborted || !e || (receipt.host ? singleReplacement(e) !== receipt.host.origin : e.surfaceOp !== 'append') ||
        !raw || !emitted || singleReplacement(emitted) !== original || !rep ||
        rep.id !== raw.id || rep.toolCallId !== raw.toolCallId || emitted.data.turn !== e.data.turn || emitted.data.step !== e.data.step)
        return;
    const text = textOf(raw);
    if (text === undefined || !overLimit(text) || digest(text) !== receipt.hash)
        return;
    const expected = excerpt(text, original, receipt.hash, receipt.category, receipt.host ? 2 : 1);
    if (textOf(rep) !== expected)
        return;
    if (receipt.host && !receipt.validated) {
        const projected = s.deriveEventMessage(e);
        if ((projected !== raw && !isDeepStrictEqual(projected, raw)) || !isDeepStrictEqual(rewrittenData(e.data, raw, expected), emitted.data) ||
            !await verifyHostEdge(s, e, receipt.host, text, receipt.origin) || signal?.aborted)
            return;
        receipt.validated = true; // the durable log is immutable; paging B need not re-read A
    }
    return text;
}
//# sourceMappingURL=read-history-prune.js.map