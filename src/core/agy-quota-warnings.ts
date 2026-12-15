/** Only suppress known third-party labels. Mixed and unknown groups still warn. */
export function isThirdPartyQuotaGroup(name: string): boolean {
  const label = name.trim()
  return /^(?:claude\s+and\s+gpt|claude|gpt)\s+models$/i.test(label)
    || /^claude\s*&\s*gpt\s*\(\s*shared\s*\)$/i.test(label)
}
