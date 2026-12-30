import { z } from 'zod';

export const MEMORY_CANDIDATE_KINDS = ['project-doc', 'runtime-rule', 'memory-space'] as const;
export type MemoryCandidateKind = typeof MEMORY_CANDIDATE_KINDS[number];

const candidateText = z.string().trim().min(1).max(2000);
export const memoryCandidateSchema = z.strictObject({
  kind: z.enum(MEMORY_CANDIDATE_KINDS),
  fact: candidateText,
  evidence: z.string().trim().min(1).max(500).optional(),
});
export type MemoryCandidate = z.infer<typeof memoryCandidateSchema>;

export const memoryCandidatesSchema = z.array(memoryCandidateSchema).max(16);

export function normalizeMemoryCandidates(value: unknown): MemoryCandidate[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.slice(0, 16).flatMap(item => {
    const parsed = memoryCandidateSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }).filter(item => {
    const key = JSON.stringify([item.kind, item.fact, item.evidence]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Parse the legacy worker footer without treating its text as instructions. */
export function extractMemoryCandidates(text: string): MemoryCandidate[] {
  if (!text) return [];
  const marker = '### Memory Candidates';
  const start = text.lastIndexOf(marker);
  if (start < 0) return [];
  const rows: MemoryCandidate[] = [];
  for (const line of text.slice(start + marker.length).split(/\r?\n/)) {
    const match = /^\s*-\s*\[(project-doc|runtime-rule|memory-space)\]\s+(.+?)(?:\s+\(evidence:\s*([^)]*)\))?\s*$/.exec(line);
    if (!match) continue;
    const fact = match[2]!.trim();
    const evidence = match[3]?.trim();
    const parsed = memoryCandidateSchema.safeParse({ kind: match[1], fact, ...(evidence ? { evidence } : {}) });
    if (parsed.success) rows.push(parsed.data);
    if (rows.length >= 16) break;
  }
  return normalizeMemoryCandidates(rows);
}
