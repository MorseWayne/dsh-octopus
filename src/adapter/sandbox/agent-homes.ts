import path from 'node:path';
import { isWithinDirectory } from './paths.ts';

export type IsolatedAgentId = 'codex' | 'opencode';

export const ISOLATED_HOMES_DIRNAME = 'isolated-homes';
export const ISOLATED_AGENT_IDS: readonly IsolatedAgentId[] = ['codex', 'opencode'] as const;

export interface AgentHomeLayout {
  readonly agent: IsolatedAgentId;
  /** Shared container `<stateDir>/isolated-homes`. */
  readonly containerRoot: string;
  /** Agent-owned root `<stateDir>/isolated-homes/<agent>` (all subdirs belong to this agent). */
  readonly root: string;
  /** Primary data/credential directory (`CODEX_HOME` or `XDG_DATA_HOME/opencode`). */
  readonly dataDir: string;
  /** Projected non-credential config root (`CODEX_HOME` or `XDG_CONFIG_HOME`). */
  readonly configDir: string;
  /** Relative segments from `containerRoot` to `dataDir`. */
  readonly dataSegments: readonly string[];
  /** Credential/database filenames inside `dataDir` that must remain regular unlinked files. */
  readonly protectedFiles: readonly string[];
}

export function isolatedHomesContainer(canonicalStateDir: string): string {
  return path.join(canonicalStateDir, ISOLATED_HOMES_DIRNAME);
}

/**
 * Single source of truth for isolated per-agent directory layout beneath `<stateDir>/isolated-homes`.
 * Both storage setup, host-config projection, and bwrap confinement masks derive paths exclusively from here.
 */
export function agentHomeLayoutFromContainer(containerRoot: string, agent: IsolatedAgentId): AgentHomeLayout {
  if (agent === 'codex') {
    const root = path.join(containerRoot, 'codex');
    return {
      agent,
      containerRoot,
      root,
      dataDir: root,
      configDir: root,
      dataSegments: ['codex'],
      protectedFiles: ['auth.json'],
    };
  }
  const root = path.join(containerRoot, 'opencode');
  return {
    agent,
    containerRoot,
    root,
    dataDir: path.join(root, 'data', 'opencode'),
    configDir: path.join(root, 'config'),
    dataSegments: ['opencode', 'data', 'opencode'],
    protectedFiles: ['opencode.db', 'opencode.db-wal', 'opencode.db-shm', 'auth.json'],
  };
}

export function agentHomeLayout(canonicalStateDir: string, agent: IsolatedAgentId): AgentHomeLayout {
  return agentHomeLayoutFromContainer(isolatedHomesContainer(canonicalStateDir), agent);
}

/** Identifies which isolated agent owns `activePath` beneath `containerRoot`, if any. */
export function resolveActiveIsolatedAgent(containerRoot: string, activePath: string | null | undefined): AgentHomeLayout | undefined {
  if (!activePath) return undefined;
  for (const agent of ISOLATED_AGENT_IDS) {
    const layout = agentHomeLayoutFromContainer(containerRoot, agent);
    if (isWithinDirectory(activePath, layout.root)) return layout;
  }
  return undefined;
}

/** Returns the root directories of all other isolated agents under `containerRoot`. */
export function siblingIsolatedAgentRoots(containerRoot: string, activeAgent: IsolatedAgentId): string[] {
  return ISOLATED_AGENT_IDS
    .filter(agent => agent !== activeAgent)
    .map(agent => agentHomeLayoutFromContainer(containerRoot, agent).root);
}
