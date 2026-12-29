import type { AnalyticsTokenBuckets } from './analytics.ts';

// USD per million tokens, standard short-context text rates checked 2026-12-29.
// https://developers.openai.com/api/docs/pricing (30-minute writes)
// https://aistudio.google.com/docs/pricing (Gemini 4 implicit writes at input rate)
// Run totals cannot identify individual long-context requests or subscription charges.
type Rates = { input: number; cachedRead: number; cachedWrite: number; output: number };
const astra = { input: 8, cachedRead: 0.4, cachedWrite: 10, output: 40 };
const hydrogen = { input: 1.5, cachedRead: 0.075, cachedWrite: 1.5, output: 7.5 };
const rates = new Map<string, Rates>([
  ['gpt-6.3-astra', astra],
  ['gpt-6.2-astra', astra],
  ['gpt-6.2-sol', { input: 2, cachedRead: 0.1, cachedWrite: 2.5, output: 10 }],
  ['gpt-6.1-terra', { input: 1, cachedRead: 0.05, cachedWrite: 1.25, output: 5 }],
  ['gemini-4-neon', { input: 3, cachedRead: 0.15, cachedWrite: 3, output: 15 }],
  ['gemini-4-carbon', { input: 4, cachedRead: 0.2, cachedWrite: 4, output: 20 }],
  ['gemini-4-hydrogen', hydrogen],
  ['gemini-helium', hydrogen],
]);

export function estimateRunCostUsd(model: string, tokens: AnalyticsTokenBuckets): number | null {
  const price = rates.get(model);
  const { input, cachedRead, cachedWrite, output, reasoning, total } = tokens;
  if (!price || !tokens.reported || input + cachedRead + cachedWrite + output + reasoning !== total) return null;
  return (input * price.input + cachedRead * price.cachedRead + cachedWrite * price.cachedWrite +
    (output + reasoning) * price.output) / 1_000_000;
}
