// Manual text is not an executor or a routing grant. The Host separately
// checks the live service, its built-in transport and each authorization.
export const nativePromptLimit = 4000;
export const nativeAnswerLimit = 32_768;
export const nativeReviewMs = 60_000;
export const nativeSendMs = 45_000;
export const nativeNonce = /^[a-f0-9]{48}$/;

// OpenCode 2.5.1. Only these built-in package / endpoint pairs were
// verified with the stateless text API. Both provider and model must match.
export const nativeTextProviders = [
  { id:'google', name:'Google', package:'@opencode/ai/providers/google/interactions',
    baseURL:'https://generativelanguage.googleapis.com/v1beta', compatibility:{ supportsSystemUpdates:true } },
  { id:'deepseek', name:'DeepSeek', package:'@opencode/ai/providers/deepseek',
    baseURL:'https://api.deepseek.com', compatibility:{ reasoningField:'reasoning_content', maxTokensField:'max_tokens' } },
  { id:'groq', name:'Groq', package:'@opencode/ai/providers/groq',
    baseURL:'https://api.groq.com/openai/v1', compatibility:undefined },
  { id:'mistral', name:'Mistral', package:'@opencode/ai/providers/mistral',
    baseURL:'https://api.mistral.ai/v1', compatibility:undefined },
] as const;

// Split once. The rest is the exact catalog ID, including namespaces such
// as openai/gpt-oss-120b. Never use it to construct a URL or select a variant.
export function nativeTextModel(ref: string) {
  const slash = ref.indexOf('/');
  if (slash < 1) return;
  const provider = nativeTextProviders.find(p => p.id === ref.slice(0, slash));
  const id = ref.slice(slash + 1);
  if (provider && id.length <= 192 && id.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9_.:+-]{0,127}$/.test(part)))
    return { provider, id };
}

// Conservative screening, not a guarantee against transformed credentials.
const field = /(?:\bkey|\baccess|\brefresh|authorization|cookie|password|client[_ -]?secret|api[_ -]?key|(?:access|refresh|id)[_ -]?token|secret|token|credential(?:[_ -]?id)?|ticket|textOffer|settings|baseURL|headers|\berror)["']?\s*[:=]/i;
const key = /(?:\b(?:basic|bearer)\s+[\w+./=-]{6,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[\w-]{12,}|ya29\.[\w.-]{8,}|gsk_[\w-]{8,}|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?<![a-f0-9])[a-f0-9]{48}(?![a-f0-9]))/i;

export function resemblesNativeSecret(text: string) {
  if (key.test(text)) return true;
  // Mistral API keys have no fixed prefix. Err on the side of withholding
  // a high-diversity opaque identifier rather than returning a possible key,
  // while sparing standard Git SHA-1/SHA-256 hex digests and ordinary code identifiers.
  for (const [word] of text.matchAll(/[A-Za-z0-9]{32,}|(?<![\w-])[\w-]{32}(?![\w-])/g)) {
    if (new Set(word).size < 12) continue;
    if (/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(word)) continue;
    if (/^[A-Za-z_]+$/.test(word) && !/[A-Z]{6,}/.test(word)) continue;
    return true;
  }
  return false;
}

export function safeNativeText(value: unknown, limit: number): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit ||
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u.test(value)) return false;
  const normalized = value.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '');
  return !field.test(normalized) && !resemblesNativeSecret(normalized) && !key.test(normalized.replace(/\s/g, ''));
}

export type NativeTextRequest =
  | { action: 'prepareText'; offer: string; model: string; prompt: string; review: true }
  | { action: 'sendText'; ticket: string; model: string; prompt: string;
      confirmSend: true; allowRetries: true; acceptMultipleCharges: true };
