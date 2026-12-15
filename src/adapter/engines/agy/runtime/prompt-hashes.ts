import { createHash } from 'node:crypto'

// Part of the persisted session format. Keep splitting and hashing identical
// when recording the session and comparing a later prompt after a restart.
export function systemPromptBlocks(text: string) {
  return text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean)
}

export function systemPromptBlockHash(block: string) {
  return createHash('sha256').update(block, 'utf8').digest('hex').slice(0, 16)
}

export function computeSystemPromptBlockHashes(append: string): string[] {
  const hashes = new Set<string>()
  for (const block of systemPromptBlocks(append)) {
    hashes.add(systemPromptBlockHash(block))
    if (hashes.size >= 64) break
  }
  return [...hashes]
}
