import type { previewSample } from './preview-evidence.ts';
type PreviewRow = ReturnType<typeof previewSample>['rows'][number];
/** Explain an empty sample using only the selected routes. A catalog failure or missing grant
 * on an unselected route must never be given as the reason the selection did not qualify. */
export declare function emptySampleReason(rows: readonly PreviewRow[], ready: boolean, empty: boolean, undocumented: boolean): "notVerified" | "notListed" | "effortUnknown" | "grantUnknown" | "profileMissing" | "poolEmpty" | "poolUnknownPreview" | "incompletePool" | "sampleEmpty";
export {};
