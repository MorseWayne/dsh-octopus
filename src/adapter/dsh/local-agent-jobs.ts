import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session';

/** Minimal structural surface of DSH's optional `ctx.jobs` service (`@deepseek-ai/dsh-jobs`). */
export interface DshJobHandle {
  readonly id: string;
  append(text: string, options?: { channel?: 'stdout' | 'stderr' | 'log'; gapBefore?: true }): void;
  updateProgress(line: string): void;
}

export interface DshJobOutcome {
  status: 'completed' | 'killed' | 'failed';
  detail?: string;
  exitCode?: number;
  result?: string;
}

export interface DshJobHooks {
  cancel(reason?: string): void;
  done: Promise<DshJobOutcome>;
}

export interface DshJobView {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed';
  readonly progress?: string;
  readonly detail?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export interface DshJobSpec {
  kind: string;
  label: string;
  owner?: SessionId;
  toolCall?: { readonly callId: string; readonly rootCallId: string };
  outputLimitBytes?: number;
  run(job: DshJobHandle): DshJobHooks;
}

export interface DshJobRegistry {
  start(spec: DshJobSpec): string;
  wait(id: string, timeoutMs: number, caller?: SessionId, signal?: AbortSignal): Promise<DshJobView>;
  kill(id: string, caller?: SessionId, reason?: string): 'requested' | 'already-finished';
  remove(id: string, caller?: SessionId): void;
}

export function getDshJobRegistry(ctx: Context): DshJobRegistry | undefined {
  const raw = (ctx as unknown as { get?(key: string): unknown }).get?.('jobs');
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<DshJobRegistry>;
  if (
    typeof candidate.start === 'function'
    && typeof candidate.wait === 'function'
    && typeof candidate.kill === 'function'
    && typeof candidate.remove === 'function'
  ) {
    return candidate as DshJobRegistry;
  }
  return undefined;
}
