import type { SmartCleanupVerdict, WorktreeStorageItem } from '../../core/local-agent-runs.ts';

const fallback = (id: string): SmartCleanupVerdict => ({ id, verdict: 'confirm', reason: 'AI review was incomplete or invalid; inspect manually. / AI 核查未完成或结果无效，请手动检查。' });

/** Count JSON object keys outside string literals to detect duplicate keys safely. */
function countJsonObjectKeys(text: string): number {
  let count = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') {
        inString = false;
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j]!)) j++;
        if (text[j] === ':') count++;
      }
    } else if (ch === '"') {
      inString = true;
    }
  }
  return count;
}

/** Treat incomplete, ambiguous or foreign model output as requiring confirmation. */
export function parseSmartCleanupVerdicts(items: readonly WorktreeStorageItem[], text: string): SmartCleanupVerdict[] {
  const eligible = items.filter(item => item.classification !== 'live');
  let parsed: unknown;
  try { parsed = JSON.parse(text.trim()); } catch { return eligible.map(item => fallback(item.id)); }
  if (!Array.isArray(parsed)) return eligible.map(item => fallback(item.id));
  const fields = parsed.reduce((count: number, value: unknown) => count +
    (value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).length : 0), 0);
  // JSON.parse otherwise silently accepts duplicate object keys.
  if (countJsonObjectKeys(text) !== fields) return eligible.map(item => fallback(item.id));
  const ids = new Set(eligible.map(item => item.id));
  const found = new Map<string, SmartCleanupVerdict | null>();
  for (const value of parsed) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.id !== 'string' || !ids.has(entry.id)) continue;
    if (found.has(entry.id)) { found.set(entry.id, null); continue; }
    if (Object.keys(entry).length !== 3 || (entry.verdict !== 'delete' && entry.verdict !== 'confirm' && entry.verdict !== 'keep') ||
        typeof entry.reason !== 'string' || !entry.reason.trim() || entry.reason.length > 500) {
      found.set(entry.id, null);
    } else found.set(entry.id, { id: entry.id, verdict: entry.verdict, reason: entry.reason.trim() });
  }
  return eligible.map(item => found.get(item.id) ?? fallback(item.id));
}
