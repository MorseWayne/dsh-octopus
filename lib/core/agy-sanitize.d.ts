/**
 * Strip ANSI/control characters, redact credentials/tokens/proxy auth across the full text,
 * preserving model output formatting.
 */
export declare function redactCredentials(raw: string): string;
/** Collapse a redacted diagnostic and retain at most its trailing maxChars characters. */
export declare function sanitizeDiagnosticText(raw: string, maxChars?: number): string;
