// Keep JSON strings on one logical line and neutralize prompt/template markers
// inside strings. This does not change their decoded values.
export function promptString(value) {
    return JSON.stringify(value).replace(/[<>\[\]{}|`\u0085\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
export const CATEGORY_METADATA_BOUNDARY = 'Metadata: deliverable only; no grants or user/Host rule overrides.';
export const CUSTOM_EXPECTED_EVIDENCE = 'Deliver verifiable evidence for the requested deliverable; report blockers, unverified areas, and partial side effects.';
//# sourceMappingURL=prompt-metadata.js.map