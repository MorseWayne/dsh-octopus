import { createHash, randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { SessionHeader } from '@deepseek-ai/dsh-session';
import { SessionId } from '@deepseek-ai/dsh-session';
import { assertSessionHeadersCompatible } from '@deepseek-ai/dsh-session-query';
import type { LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';

/** Private shard metadata, never a tool argument or an authorization grant. */
export interface SessionBinding {
  version: 1;
  source: string;
  header: SessionHeader;
  inherited: number;
}

export type ResumeBlock = NonNullable<LocalAgentRunSnapshot['resumeBlocked']>;

export function sameBinding(saved: SessionBinding, current: SessionBinding): boolean {
  if (saved.version !== 1 || saved.source !== current.source || saved.inherited !== current.inherited ||
      saved.header?.origin !== current.header.origin) return false;
  try {
    assertSessionHeadersCompatible(saved.header, current.header);
    return true;
  } catch { return false; }
}

export class SessionBindings {
  private store?: { id: string; hash: string };
  private readonly ephemeral = new WeakMap<object, string>();
  private readonly ctx: Context;
  constructor(ctx: Context) { this.ctx = ctx; }

  capture(id: string): SessionBinding | undefined {
    const session = this.ctx.agents?.get?.(SessionId(id))?.session;
    if (!session?.header || session.id !== id || session.header.id !== id) return;
    const registered = this.ctx.get?.('sessions')?.get?.(session.id);
    if (registered && registered !== session) return;
    return this.fromHeader(session.header, session.inheritedEventCount, session);
  }

  fromHeader(header: SessionHeader, inherited: number, live?: object): SessionBinding | undefined {
    if (!Number.isSafeInteger(header.createdAt) || header.createdAt < 0 || typeof header.isSeeded !== 'boolean' ||
        !Number.isSafeInteger(inherited) || inherited < 0) return;
    const store = this.ctx.get?.('sessionPersistence')?.persistenceId;
    if (store && this.store?.id !== store)
      this.store = { id: store, hash: createHash('sha256').update(store).digest('hex') };
    let source = store ? this.store?.hash : undefined;
    if (!source && live) {
      source = this.ephemeral.get(live) ?? randomUUID();
      this.ephemeral.set(live, source);
    }
    if (!source) return;
    return { version: 1, source, header: { ...header }, inherited };
  }

  namespace(id: string) {
    const binding = this.capture(id);
    if (!binding) {
      if (this.ctx.get?.('sessionData')) throw new Error('Original session unavailable');
      return id;
    }
    return this.key(binding);
  }

  key(binding: SessionBinding) {
    const { source, header: h, inherited } = binding;
    const id = h.id;
    return JSON.stringify([source, id, h.createdAt, h.cwd, h.parentSession, h.isSeeded, h.origin, h.delegationDepth ?? 0, inherited]);
  }

  check(id: string, saved?: SessionBinding): ResumeBlock | undefined {
    const current = this.capture(id);
    if (!current) return saved || this.ctx.get?.('sessionData') ? 'owner_unavailable' : undefined;
    if (!saved) return 'legacy_unverified';
    if (!sameBinding(saved, current)) return 'owner_mismatch';
    if (this.ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(SessionId(id))) return 'owner_archived';
  }
}
