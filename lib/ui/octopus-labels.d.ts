import type { LocalAgentRunPhase } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';
export declare function executionLabel(value: string | undefined, t: Translate): string;
export declare function phaseLabel(phase: LocalAgentRunPhase, t: Translate): string;
