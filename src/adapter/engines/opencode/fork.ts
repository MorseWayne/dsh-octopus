import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { OPEN_CODE_VERSION, OpenCodeFailure } from '../../../core/opencode.ts';
import { blankSchema, projectForkDatabase } from './fork-database.ts';
import type { SandboxSession, sandboxSession } from './sandbox.ts';
import { sessionDirectory, sessionLease, type ForkSource } from './session-state.ts';

export interface OpenCodeFork {
  root: string;
  source: ForkSource;
  signal: AbortSignal;
  claim(): void;
  check(): void;
}

export async function forkSession(root: string, grant: OpenCodeFork, input: SandboxSession, session: typeof sandboxSession) {
  const { source } = grant;
  const { signal, workspace, command, dataDir, model } = input;
  if (grant.root !== root || !workspace || !dataDir || !model || model !== source.model || input.thread || input.identity || input.mcp ||
      input.turnSkill || !input.prompt) throw new OpenCodeFailure('opencode_denied');
  const checkWorkspace = () => {
    signal.throwIfAborted();
    grant.check();
    input.checkWorkspace?.();
  };
  checkWorkspace();
  const parent = sessionDirectory(root, source.owner, source.run);
  const { DatabaseSync } = await import('node:sqlite');
  const lease = sessionLease(DatabaseSync, parent, true);
  try {
    checkWorkspace();
    let child: Awaited<ReturnType<typeof projectForkDatabase>>;
    const scratch = await mkdtemp(join(root, '.fork-'));
    try {
      const blank = join(scratch, 'blank');
      const copy = join(scratch, 'copy');
      await mkdir(blank, { mode: 0o700 });
      await mkdir(copy, { mode: 0o700 });
      const base = { command, signal, workspace, model, checkWorkspace };
      const init = await session({ ...base, dataDir: blank, forkStage: 'schema' });
      if (init.version !== OPEN_CODE_VERSION || !init.declared.fork || !init.declared.loadSession || init.thread)
        throw new OpenCodeFailure('opencode_handshake');
      checkWorkspace();
      const schema = await blankSchema(blank, join(scratch, 'schema'), signal);
      const history = await projectForkDatabase(join(parent, 'db'), join(scratch, 'source'), schema, copy,
        source.thread, model, source.answerHash, signal);
      checkWorkspace();
      const fork = await session({ ...base, dataDir: copy, thread: source.thread, forkStage: 'fork' });
      if (fork.version !== OPEN_CODE_VERSION || !fork.declared.fork || !fork.declared.loadSession ||
          !fork.thread || fork.thread === source.thread || !fork.models.some(m => m.id === model && m.isDefault))
        throw new OpenCodeFailure('opencode_session_mismatch');
      checkWorkspace();
      child = await projectForkDatabase(copy, join(scratch, 'result'), schema, dataDir, fork.thread, model, source.answerHash, signal, history);
    } finally { await rm(scratch, { recursive: true, force: true }); }
    checkWorkspace();
    // The prompt process gets just the materialized child. The parent is
    // independent as soon as the approved prompt has been written.
    const result = await session({ ...input, thread: child.thread, forkStage: 'load', checkWorkspace,
      forkReplay: { user: child.user, assistant: child.last },
      onEvent(event) {
        if (event.openCodeGrant && lease.isOpen) lease.close();
        input.onEvent?.(event);
      },
    });
    if (result.version !== OPEN_CODE_VERSION || result.thread !== child.thread || result.resumedVia !== 'load')
      throw new OpenCodeFailure('opencode_session_mismatch');
    return result;
  } finally { if (lease.isOpen) lease.close(); }
}
