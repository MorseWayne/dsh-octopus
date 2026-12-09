import { decodeMirrorCallId } from "./run-store.js";
import { projectToolReceipt } from "./tool-receipt.js";
const STEP_SNAPSHOTS = new Set(['time-context', 'runtime-context', 'ptc-mode']);
function isStepSnapshot(message) {
    return message.source?.form === 'snapshot' || STEP_SNAPSHOTS.has(message.source?.kind ?? '');
}
export function continuationSource(message) {
    const kind = message?.source?.kind;
    return kind && /^[a-z0-9_-]{1,80}$/i.test(kind) ? kind : 'unknown';
}
/** A delayed ACP receipt alone cannot start another prompt after its recording was retired. */
export function endsWithAcpReceipt(messages) {
    const last = messages.findLast(message => message.role !== 'developer' && message.role !== 'system' && !isStepSnapshot(message));
    if (!last)
        return false;
    const isAcpId = (id) => typeof id === 'string' && decodeMirrorCallId(id) !== null;
    if (last.role === 'tool')
        return isAcpId(last.toolCallId);
    return last.role === 'user' && last.content.length > 0 &&
        last.content.every(block => block.type === 'tool-result' && isAcpId(block.toolCallId));
}
/** Both routing and result delivery use this one scan, bound to the outstanding host step. */
export function detectContinuation(messages, rec, hasHostTurn = false) {
    if (!rec || rec.isReleased || rec.isCancelled)
        return null;
    const toolResults = [];
    const seenToolResults = new Set();
    let firstResult = messages.length;
    const collectResult = (id, content, isError, index) => {
        const parsed = typeof id === 'string' ? decodeMirrorCallId(id) : null;
        if (!parsed || parsed.runId !== rec.id || !rec.expectsToolResult(parsed.itemIndex))
            return false;
        firstResult = index;
        if (!seenToolResults.has(parsed.itemIndex)) {
            seenToolResults.add(parsed.itemIndex);
            toolResults.push({ itemIndex: parsed.itemIndex, result: projectToolReceipt(content, isError) });
        }
        return true;
    };
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role === 'developer' || message.role === 'system')
            continue;
        if (message.role === 'tool') {
            if (!collectResult(message.toolCallId, message.content, message.isError, i))
                break;
        }
        else if (message.role === 'user') {
            for (let j = message.content.length - 1; j >= 0; j--) {
                const block = message.content[j];
                if (block.type === 'tool-result')
                    collectResult(block.toolCallId, block.content, block.isError, i);
            }
        }
        else {
            break;
        }
    }
    if (toolResults.length === 0)
        return null;
    const midTurnMessages = [];
    const batch = Math.max(...seenToolResults);
    for (let i = firstResult; i < messages.length; i++) {
        const message = messages[i];
        if (message.role !== 'user' || isStepSnapshot(message))
            continue;
        const text = message.content.flatMap(block => block.type === 'text' && block.text ? [block.text] : []).join('\n');
        if (!text.trim())
            continue;
        // Without host events, a settled prompt plus a trailing conversational message cannot
        // prove it is the same turn. A bare outstanding receipt can still drain buffered output.
        if (rec.isSettled && !hasHostTurn)
            return null;
        midTurnMessages.push({
            key: message.id ? `id:${message.id}` : `step:${batch}:${midTurnMessages.length}`,
            source: continuationSource(message),
            text,
        });
    }
    return { toolResults: toolResults.reverse(), midTurnMessages };
}
//# sourceMappingURL=continuation.js.map