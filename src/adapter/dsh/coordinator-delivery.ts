import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';
import { resultPage } from './local-agent-turn-driver.ts';
import { reviewStatus } from './root-review-pages.ts';

export const coordinatorWorktreeActions = ['pending', 'inspect', 'diff', 'file_diff', 'status'] as const;

// Budget the escaped JSON value, not Unicode code units. Leave room for the
// tool envelope below the reverse MCP inline limit (6500 bytes).
const INLINE_BYTES = 5100;
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= INLINE_BYTES;

export function coordinatorResultPage(result: LocalAgentTurnResult, offset: number) {
  const { agentMerge, ...bodyOnly } = result;
  const page = { ...resultPage(bodyOnly, offset), ...(agentMerge && !offset && { agentMerge: reviewStatus(agentMerge) }) };
  if (fits(page)) return page;
  const field = result.response === undefined ? 'error' : 'response';
  const body = result[field] ?? '';
  const base = { runId: result.runId, turn: result.turn, status: result.status,
    ...(offset === 0 && result.receipt && { receipt: result.receipt }), metadataOmitted: true };
  let low = 0;
  let high = Math.min(INLINE_BYTES, body.length - offset);
  // Try the full remainder first: dropping nextOffset can make the last page smaller.
  let size = high;
  for (;;) {
    let end = offset + size;
    if (size && /[\uD800-\uDBFF]/.test(body[end - 1]!) && /[\uDC00-\uDFFF]/.test(body[end] ?? '')) end++;
    const chunk = { ...base, [field]: body.slice(offset, end), ...(end < body.length ? { nextOffset: end } : {}) };
    if (fits(chunk)) {
      if (size === high) return chunk;
      low = size;
    } else {
      if (size < 2) throw new PreparationRefused('Result metadata exceeds the inline budget.');
      high = size - 1;
    }
    size = Math.ceil((low + high) / 2);
  }
}

export function pageItems(items: unknown[], offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) throw new PreparationRefused('Invalid item offset');
  const page: unknown[] = [];
  for (const item of items.slice(offset)) {
    if (!fits([...page, item])) break;
    page.push(item);
  }
  if (!page.length && offset < items.length) throw new PreparationRefused('Review metadata too large; inspect this task in the workbench.');
  const next = offset + page.length;
  return { items: page, ...(next < items.length && { nextOffset: next }) };
}
