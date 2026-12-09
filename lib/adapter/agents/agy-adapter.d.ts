import type { AgyAcpEngine } from '../engines/agy/engine.ts';
import type { AgentAdapter } from './types.ts';
export declare function createLegacyAgyAdapter(): AgentAdapter;
export declare function createEmbeddedAgyAdapter(engine: AgyAcpEngine): AgentAdapter;
