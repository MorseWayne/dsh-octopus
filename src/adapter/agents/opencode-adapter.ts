import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveLocalAgentCommand } from './cli.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from './types.ts';
import { isProtectedExternalReadPath } from '../engines/agy/runtime/permission-manager.ts';
import { assertTrustedDirectory, sandboxSession } from '../engines/opencode/sandbox.ts';

async function privateDirectory(path: string, create: boolean) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const dir = await lstat(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw new Error('OpenCode requires an owner-only state directory');
}

async function execute(stateDir: string, run: LocalAgentExecutionRequest, session: typeof sandboxSession) {
  if (run.allowWrite || run.inWorktree || run.images?.length || run.accountId || run.capabilityBridge ||
      run.cliEffort || run.fastMode !== undefined || run.additionalReadRoots?.length || (run.approvalPolicy && run.approvalPolicy !== 'auto'))
    throw new Error('OpenCode supports read-only text turns with the anonymous built-in provider only');
  if (!run.runId || !run.ownerSessionId) throw new Error('OpenCode requires the owning Octopus run and DSH session');
  const fresh = run.resumeThreadId === undefined;
  const start = Date.now();
  const signal = AbortSignal.any([run.signal, AbortSignal.timeout(run.timeoutMs)]);
  signal.throwIfAborted();
  const cwd = await realpath(run.cwd);
  if (isProtectedExternalReadPath(cwd)) throw new Error('OpenCode requires a project workspace outside protected paths');
  const workspace = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (await realpath('/proc/self/fd/' + workspace.fd) !== cwd) throw new Error('OpenCode workspace changed during setup');
    const stat = await workspace.stat({ bigint: true });
    const binding = { run: run.runId, owner: run.ownerSessionId, cwd, dev: String(stat.dev), ino: String(stat.ino) };
    const key = createHash('sha256').update(JSON.stringify([binding.owner, binding.run])).digest('hex');
    if (fresh) await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const root = join(await realpath(stateDir), 'opencode');
    await assertTrustedDirectory(dirname(root), process.getuid!(), (await lstat('/')).uid);
    await privateDirectory(root, fresh);
    const directory = join(root, key);
    if (!fresh && !(await lstat(directory).catch(() => undefined))) throw new Error('OpenCode owner or run mismatch');
    await privateDirectory(directory, fresh);
    // An OS-backed exclusive lease releases on process death. The CLI only sees db/.
    const { DatabaseSync } = await import('node:sqlite');
    const lease = new DatabaseSync(join(directory, 'lease.sqlite'));
    try {
      lease.exec('BEGIN IMMEDIATE');
      const metadata = join(directory, 'session.json');
      const dataDir = join(directory, 'db');
      let stored: typeof binding & { thread: string } | undefined;
      try { stored = JSON.parse(await readFile(metadata, 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (stored || run.resumeThreadId !== undefined) {
        if (!stored || !run.resumeThreadId || stored.thread !== run.resumeThreadId ||
            stored.cwd !== cwd || stored.dev !== binding.dev || stored.ino !== binding.ino ||
            stored.run !== binding.run || stored.owner !== binding.owner)
          throw new Error('OpenCode session, owner, run or workspace mismatch');
      }
      await privateDirectory(dataDir, fresh);
      const result = await session({ command: run.command, workspace, dataDir, signal, prompt: run.prompt, model: run.cliModel,
        ...(run.systemInstructions && { instructions: run.systemInstructions }), ...(stored && { thread: stored.thread }),
        ...(run.onEvent && { onEvent: run.onEvent }),
        async onSession(thread) {
          if (!stored) {
            await writeFile(metadata + '.tmp', JSON.stringify({ ...binding, thread }), { mode: 0o600 });
            await rename(metadata + '.tmp', metadata);
          }
          run.onEvent?.({ kind: 'phase', summary: 'OpenCode session ready', threadId: thread });
        },
      });
      return { threadId: result.thread, response: result.answer, durationMs: Date.now() - start,
        ...(result.usage && { usage: result.usage }),
        continuationMode: stored ? 'resumed_thread' as const : 'new_thread' as const,
        ...(result.resumedVia && { resumedVia: result.resumedVia }),
        ...(run.systemInstructions && { systemDelivery: 'agents_md' as const }) };
    } finally { lease.close(); }
  } finally { await workspace.close(); }
}

export function createOpenCodeAdapter(stateDir: string, session = sandboxSession): AgentAdapter {
  const manifest = { id: 'opencode', label: 'OpenCode', atlasProvider: 'opencode', multiAccount: false, quotaGranularity: 'none',
    supportsStrictReadOnly: true, supportsWorktreeConfinement: false, supportsNativeResume: true, supportsLiveSteer: false, supportsMcpBridge: [] } as const;
  return { manifest, requiresExecutable: true, requiresParent: true,
    async probe(entry, options) {
      const base = { id: manifest.id, label: manifest.label, enabled: entry.enabled, models: [], probedAt: Date.now(), available: false };
      if (!entry.enabled) return base;
      const { command, error } = resolveLocalAgentCommand('opencode', entry.command);
      if (!command) return { ...base, unavailableReason: 'missing-executable', error: error ?? 'OpenCode executable missing' };
      const signal = AbortSignal.timeout(20000);
      try {
        const { models } = await session({ command, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal });
        return { ...base, command, version: '2.5.1', models, available: models.length > 0, ...(!models.length && { error: 'No supported anonymous OpenCode model' }) };
      } catch (err) {
        return { ...base, error: err instanceof Error ? err.message.slice(0, 400) : 'OpenCode probe failed' };
      }
    },
    executeTurn: run => execute(stateDir, run, session),
  };
}
