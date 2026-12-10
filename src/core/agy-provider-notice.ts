const BLANK_LINE = /\r?\n[ \t]*\r?\n/;
const AGY_GOOGLE_RPC_ERROR = /^\u26a0 (?:CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED) \(code (?:[45]\d{2}|[1-9]|1[0-6])\)(?::(?: |$|\r?\n)|$)/;
const AGY_EXECUTOR_OR_REQUEST_ERROR = /^\u26a0 (?:(?:agent executor error|failed to construct executor|request failed \(code [45]\d{2}\)|request failed with status [45]\d{2}):(?: |$|\r?\n)|request failed with empty body \(code [45]\d{2}\)$)/;
const AGY_NETWORK_ISSUE_NOTICE = '\u26a0 There was a network issue connecting to the server, please try again.';

export function isAgyProviderFailureNotice(text: string): boolean {
  const notice = text.trim();
  if (!notice.startsWith('\u26a0 ') || BLANK_LINE.test(notice)) return false;
  return notice === AGY_NETWORK_ISSUE_NOTICE
    || AGY_GOOGLE_RPC_ERROR.test(notice)
    || AGY_EXECUTOR_OR_REQUEST_ERROR.test(notice);
}
