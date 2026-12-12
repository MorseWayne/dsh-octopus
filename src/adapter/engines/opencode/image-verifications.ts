// Release evidence only. Never populate this from config, discovery, a provider
// declaration or a historical probe. The current release has no approved model.
interface Verification {
  readonly version: string;
  readonly model: string;
  readonly identity: 'anonymous';
  readonly evidence: 'random-pixels-without-tools';
  readonly approved: true;
  readonly verifiedAt: number;
  readonly expiresAt: number;
}

export const imageVerifications: readonly Verification[] = Object.freeze([]);
