import { DispatchReceiptError, receiptError } from "../../core/dispatch-receipt.js";
/** Evidence only from this exact tool body. A gate that skips it has no witness. */
export class ToolReceipts {
    witnessed = new WeakMap();
    set(exec, receipt) {
        this.witnessed.set(exec, receipt);
    }
    finalizeContent = (exec, result) => {
        if (!result.isError)
            return;
        const known = this.witnessed.get(exec);
        if (!known)
            return;
        const message = known instanceof DispatchReceiptError ? known.message
            : receiptError('accepted_with_error', 'Child accepted before the outer tool failed.', known).message;
        // The finalizer may only supplement presentation, never undo a Host block,
        // remove its diagnostic, or turn the error result back into success.
        if (!result.content.some(b => b.type === 'text' && b.text.includes(message))) {
            return [...result.content, { type: 'text', text: message }];
        }
    };
}
//# sourceMappingURL=tool-receipts.js.map