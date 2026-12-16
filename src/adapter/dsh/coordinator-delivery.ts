import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';
import { resultPage } from './local-agent-turn-driver.ts';
import { reviewStatus } from './root-review-pages.ts';

export const coordinatorWorktreeActions = ['pending', 'inspect', 'diff', 'file_diff', 'status'] as const;

// Budget the escaped JSON value, not Unicode code units. Leave room for the
// tool envelope below the reverse MCP inline limit (6500 bytes).
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= 5100;

export function coordinatorResultPage(result: LocalAgentTurnResult, offset: number) {
  const { agentMerge, ...bodyOnly } = result;
  const page = { ...resultPage(bodyOnly, offset), ...(agentMerge && !offset && { agentMerge: reviewStatus(agentMerge) }) };
  if (fits(page)) return page;
  const field = result.response === undefined ? 'error' : 'response';
  const body = result[field] ?? '';
  const base = { runId: result.runId, turn: result.turn, status: result.status,
    ...(offset === 0 && result.receipt && { receipt: result.receipt }), metadataOmitted: true };
  let size = Math.min(5000, body.length - offset);
  for (;;) {
    if (size && /[\uD800-\uDBFF]/.test(body[offset + size - 1]!) && /[\uDC00-\uDFFF]/.test(body[offset + size] ?? '')) size--;
    const chunk = { ...base, [field]: body.slice(offset, offset + size),
      ...(offset + size < body.length ? { nextOffset: offset + size } : {}) };
    if (fits(chunk) && (size || offset === body.length)) return chunk;
    if (size < 2) throw new PreparationRefused('Result metadata exceeds the inline budget.');
    size = Math.floor(size / 2);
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
