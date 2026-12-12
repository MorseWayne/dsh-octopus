import { allowedOpenCodeModel, OPEN_CODE_VERSION, OpenCodeFailure } from '../../../core/opencode.ts';
import { imageVerifications } from './image-verifications.ts';

export function verifiedImageModel(model: unknown): model is string {
  if (typeof model !== 'string' || !/^opencode\/[a-z0-9][a-z0-9.-]{0,99}-free$/.test(model) || allowedOpenCodeModel(model))
    return false;
  const now = Date.now();
  return imageVerifications.some(row => row.version === OPEN_CODE_VERSION && row.model === model &&
    row.identity === 'anonymous' && row.approved === true && row.evidence === 'random-pixels-without-tools' &&
    Number.isSafeInteger(row.verifiedAt) && row.verifiedAt > 0 && row.verifiedAt <= now &&
    Number.isSafeInteger(row.expiresAt) && now < row.expiresAt);
}

/** The host retains the selection. No file locator or reusable upload enters the adapter. */
export interface OpenCodeImage {
  take(model: string): string;
  echoes(text: string): boolean;
}

export function imageConfig(model: unknown) {
  if (!verifiedImageModel(model)) throw new OpenCodeFailure('opencode_image_model');
  return {
    model, small_model: model, enabled_providers: ['opencode'],
    agents: { title: { model }, summary: { model }, compaction: { model } },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'opencode', effect: 'allow' },
      ...['plugin.use', 'skill.use', 'websearch.use', 'integration.connect', 'tool.use'].map(action =>
        ({ action, resource: '*', effect: 'deny' })),
    ],
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
  };
}
