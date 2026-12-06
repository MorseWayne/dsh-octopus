import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools';
import { DispatchReceiptError, receiptError } from '../../core/dispatch-receipt.ts';

/** Evidence only from this exact tool body. A gate that skips it has no witness. */
export class ToolReceipts {
  private readonly witnessed = new WeakMap<Readonly<ToolExecution>, DispatchReceiptError | {name: string; executionId?: string}>();

  set(exec: Readonly<ToolExecution>, receipt: DispatchReceiptError | {name: string; executionId?: string}) {
    this.witnessed.set(exec, receipt);
  }

  readonly finalizeContent: NonNullable<ToolDefinition['finalizeContent']> = (exec, result) => {
    if (!result.isError) return;
    const known = this.witnessed.get(exec);
    if (!known) return;
    const message = known instanceof DispatchReceiptError ? known.message
      : receiptError('accepted_with_error', 'Child accepted before the outer tool failed.', known).message;
    // The finalizer may only supplement presentation, never undo a Host block,
    // remove its diagnostic, or turn the error result back into success.
    if (!result.content.some(b => b.type === 'text' && b.text.includes(message))) {
      return [...result.content, {type: 'text', text: message}];
    }
  };
}
