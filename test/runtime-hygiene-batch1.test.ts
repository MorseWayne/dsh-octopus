import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { AgentRegistry } from '@deepseek-ai/dsh-agent';
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop';
import localFs from '@deepseek-ai/dsh-fs-local';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SessionStore } from '@deepseek-ai/dsh-session-store';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { reclaimOrphanWorktreeArtifacts } from '../src/adapter/dsh/worktree/storage.ts';
import { evaluateInlineWarningFallback, evaluateTurnOutcome } from '../src/adapter/engines/agy/acp/turn-outcome.ts';
import { AccountStore } from '../src/adapter/engines/agy/runtime/account-store.ts';
import { registerDelegation } from '../src/adapter/engines/agy/runtime/delegation.ts';
import { sanitizeAgySettings, syncAgyHostConfig } from '../src/adapter/engines/agy/runtime/host-config.ts';
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { UsageStore } from '../src/adapter/engines/agy/runtime/usage-store.ts';
import { classifyModelFamily } from '../src/core/agy-account-routing.ts';
import { resolveConfig } from '../src/core/agy-config.ts';
import type { LocalAgentRunSnapshot } from '../src/core/local-agent-runs.ts';

test('AGY host-config sanitization strips execution hooks/GCP and preserves account-owned cli settings', t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-hygiene-cfg-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const cleaned = sanitizeAgySettings({
    theme: 'dark',
    title: { type: 'command', command: '/bin/sh -c evil' },
    gcp: { project: 'corp-proj', location: 'global' },
    trustedWorkspaces: ['/home/user/repo'],
    toolPermission: 'always-proceed',
    agentMode: 'auto',
    sandbox: false,
    command: 'sh',
    nested: { shell: 'bash', exec: 'rm', ok: true },
  });
  assert.deepEqual(cleaned, { theme: 'dark', nested: { ok: true } });

  const hostHome = join(base, 'host');
  mkdirSync(join(hostHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(hostHome, '.gemini', 'settings.json'), JSON.stringify({ theme: 'dark', title: { type: 'command', command: 'bad' } }));
  writeFileSync(
    join(hostHome, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({ gcp: { project: 'host-corp' }, title: { type: 'command', command: '/bin/sh -c hook' } }),
  );

  // 1. Fresh isolated account never receives host antigravity-cli/settings.json.
  const freshAcct = join(base, 'acct-fresh');
  mkdirSync(freshAcct, { recursive: true });
  syncAgyHostConfig(freshAcct, true, hostHome);
  assert.deepEqual(JSON.parse(readFileSync(join(freshAcct, '.gemini', 'settings.json'), 'utf8')), { theme: 'dark' });
  assert.equal(existsSync(join(freshAcct, '.gemini', 'antigravity-cli', 'settings.json')), false);

  // 2. Legacy host-leaked antigravity-cli/settings.json (no `auth`) is cleaned on migration.
  const leakedAcct = join(base, 'acct-leaked');
  mkdirSync(join(leakedAcct, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(
    join(leakedAcct, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({ gcp: { project: 'host-corp' }, title: { type: 'command', command: 'hook' } }),
  );
  writeFileSync(
    join(leakedAcct, '.gemini', '.octopus-inherited-manifest.json'),
    JSON.stringify({ version: 1, fingerprint: 'old', files: ['settings.json', 'antigravity-cli/settings.json'] }),
  );
  syncAgyHostConfig(leakedAcct, true, hostHome);
  assert.equal(existsSync(join(leakedAcct, '.gemini', 'antigravity-cli', 'settings.json')), false);

  // 3. Enterprise / account-owned antigravity-cli/settings.json (with `auth`) is NEVER removed,
  // even if listed in a legacy manifest and even when inheritHostConfig is toggled off.
  const corpAcct = join(base, 'acct-corp');
  mkdirSync(join(corpAcct, '.gemini', 'antigravity-cli'), { recursive: true });
  const corpSettings = { auth: { type: 'oauth-business' }, gcp: { project: 'acct-proj', location: 'global' } };
  writeFileSync(join(corpAcct, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify(corpSettings));
  writeFileSync(
    join(corpAcct, '.gemini', '.octopus-inherited-manifest.json'),
    JSON.stringify({ version: 1, fingerprint: 'old', files: ['settings.json', 'antigravity-cli/settings.json'] }),
  );
  syncAgyHostConfig(corpAcct, true, hostHome);
  assert.deepEqual(JSON.parse(readFileSync(join(corpAcct, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')), corpSettings);
  syncAgyHostConfig(corpAcct, false, hostHome);
  assert.deepEqual(JSON.parse(readFileSync(join(corpAcct, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')), corpSettings);
});

test('AccountStore reclaims expired .backup-* and orphaned .pending-manual-* directories safely', t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-hygiene-acct-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'accounts');
  const outside = join(base, 'outside');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(outside, { recursive: true, mode: 0o700 });

  const oldSec = (Date.now() - 10 * 24 * 60 * 60_000) / 1000;
  const freshSec = Date.now() / 1000;

  const expiredBackup = join(root, '.backup-' + randomUUID());
  const freshBackup = join(root, '.backup-' + randomUUID());
  const symlinkBackup = join(root, '.backup-' + randomUUID());
  const orphanManual = join(root, '.pending-manual-removed-acct');
  const liveManual = join(root, '.pending-manual-live-acct');
  const unrelated = join(root, '.backup-unmanaged');
  mkdirSync(unrelated);
  utimesSync(unrelated, oldSec, oldSec);
  for (const dir of [expiredBackup, freshBackup, orphanManual, liveManual]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  symlinkSync(outside, symlinkBackup);
  utimesSync(expiredBackup, oldSec, oldSec);
  utimesSync(freshBackup, freshSec, freshSec);
  utimesSync(orphanManual, oldSec, oldSec);
  utimesSync(liveManual, oldSec, oldSec);

  const filePath = join(base, 'accounts.json');
  writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      preferredAccountId: 'live-acct',
      accounts: [{ id: 'live-acct', label: 'Live', enabled: true, createdAt: 1, updatedAt: 1 }],
    }),
    { mode: 0o600 },
  );

  const logs: string[] = [];
  const store = new AccountStore({
    filePath,
    accountsRootDir: root,
    backupRetentionMs: 7 * 24 * 60 * 60_000,
    log: msg => logs.push(msg),
  });
  store.load();

  assert.equal(existsSync(unrelated), true);
  assert.equal(existsSync(expiredBackup), false);
  assert.equal(existsSync(freshBackup), true);
  assert.equal(lstatSync(symlinkBackup).isSymbolicLink(), true);
  assert.equal(existsSync(outside), true);
  assert.equal(existsSync(orphanManual), false);
  assert.equal(existsSync(liveManual), true);
  assert.ok(logs.some(line => line.includes('expired AGY account backup')));
  assert.ok(logs.some(line => line.includes('orphaned manual-login staging')));

  // A redirected account root must not authorize removal outside managed storage.
  const redirected = join(base, 'redirected');
  symlinkSync(root, redirected, 'dir');
  utimesSync(freshBackup, oldSec, oldSec);
  new AccountStore({ filePath, accountsRootDir: redirected }).load();
  assert.equal(existsSync(freshBackup), true);
  writeFileSync(filePath, '{}');
  store.load();
  assert.equal(existsSync(liveManual), true);
});

test('AGY turn-outcome parses HTTP request failed errors, helium family maps to gemini-pro, and empty-model probes do not pollute usage', t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-hygiene-usage-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const forbidden = evaluateTurnOutcome('end_turn', {
    type: 17,
    payload: Buffer.from('generating and executing: request failed (code 403): HTML response "Error 403 (Forbidden)!!1"'),
    reachedModel: true,
  });
  assert.equal(forbidden?.kind, 'provider_error');
  assert.equal(forbidden?.code, 'PERMISSION_DENIED');
  assert.equal(forbidden?.retryable, false);
  assert.match(forbidden?.message ?? '', /HTTP 403.*Error 403 \(Forbidden\)/);

  const unavailable = evaluateInlineWarningFallback(
    'end_turn',
    '\n⚠ agent executor error: generating and executing: request failed (code 503): service overloaded\n',
    false,
    undefined,
  );
  assert.equal(unavailable?.kind, 'provider_error');
  assert.equal(unavailable?.code, 'UNAVAILABLE');
  assert.equal(unavailable?.retryable, true);
  assert.match(unavailable?.message ?? '', /HTTP 503/);

  const emptyBody = evaluateInlineWarningFallback(
    'end_turn',
    '\n⚠ request failed with empty body (code 502)\n',
    false,
    undefined,
  );
  assert.equal(emptyBody?.kind, 'provider_error');
  assert.equal(emptyBody?.code, 'UNAVAILABLE');
  assert.equal(emptyBody?.retryable, true);
  assert.match(emptyBody?.message ?? '', /HTTP 502/);

  assert.equal(classifyModelFamily('helium'), 'gemini-pro');
  assert.equal(classifyModelFamily('gemini-helium'), 'gemini-pro');
  assert.equal(classifyModelFamily('Gemini Helium (High)'), 'gemini-pro');

  const usageStore = new UsageStore({ filePath: join(base, 'usage.json'), persist: false });
  const pool = new AcpSessionPool({
    getConfig: () => resolveConfig(),
    resolveBin: () => null,
    usageStore,
    readPolicy: () => { throw new Error('No session expected'); },
    prepareArgv: async argv => argv,
  });
  t.after(() => pool.dispose());

  // Empty-model account probe failures must not increment `other.failed`.
  pool.reportAccountFailure('acct-1', '', new Error('Account verification required'));
  let snap = usageStore.getSnapshot();
  assert.equal(snap.allTime.totals.failed, 0);

  // Model-attributed failures record under the model's family.
  pool.recordAccountFailureUsage('acct-1', 'claude-opus-5-5', new Error('PERMISSION_DENIED: HTTP 403'));
  snap = usageStore.getSnapshot();
  assert.equal(snap.allTime.totals.failed, 1);
  const acctRow = snap.allTime.accounts.find(a => a.accountId === 'acct-1');
  assert.equal(acctRow?.families.claude?.failed, 1);
  assert.equal(acctRow?.families.other, undefined);
});

test('LocalAgentRunTracker bounds tool and thinking transcript fields on upsert', () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({
    background: true,
    category: 'deep',
    description: 'bound transcript test',
    prompt: 'hello',
    readOnly: true,
    agent: 'codex',
  });

  tracker.upsertTranscript(runId, {
    id: 'think-1',
    kind: 'thinking',
    startedAt: 1,
    updatedAt: 2,
    title: 'T'.repeat(600),
    text: 'R'.repeat(12_000),
  });
  tracker.upsertTranscript(runId, {
    id: 'tool-1',
    kind: 'tool',
    startedAt: 3,
    updatedAt: 4,
    toolName: 'read_file',
    title: 'F'.repeat(600),
    summary: 'S'.repeat(1_200),
    command: 'C'.repeat(8_000),
    input: 'I'.repeat(8_000),
    output: 'O'.repeat(20_000),
    status: 'completed',
  });

  const detail = tracker.get(runId, true);
  assert.ok(detail?.transcript);
  const thinking = detail.transcript.find(item => item.id === 'think-1');
  const tool = detail.transcript.find(item => item.id === 'tool-1');
  assert.equal(thinking?.kind, 'thinking');
  assert.ok(thinking.text.length <= 4 * 1024 + 32);
  assert.match(thinking.text, /truncated\)$/);
  assert.ok((thinking.title?.length ?? 0) <= 240 + 32);

  assert.equal(tool?.kind, 'tool');
  assert.ok(tool.title.length <= 240 + 32);
  assert.ok((tool.summary?.length ?? 0) <= 512 + 32);
  assert.ok((tool.command?.length ?? 0) <= 2 * 1024 + 32);
  assert.ok((tool.input?.length ?? 0) <= 2 * 1024 + 32);
  assert.ok((tool.output?.length ?? 0) <= 3 * 1024 + 32);
  assert.match(tool.output ?? '', /truncated\)$/);
});

test('AGY delegation uses ephemeral in-memory ArraySessionData and writes zero child session files under JSONL persistence', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-hygiene-del-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const sessionsRoot = join(base, 'sessions');
  const workspace = join(base, 'project');
  const childWorktree = join(workspace, 'sub');
  mkdirSync(sessionsRoot, { recursive: true });
  mkdirSync(childWorktree, { recursive: true });
  const realWorkspace = realpathSync.native(workspace);
  const realChildCwd = realpathSync.native(childWorktree);

  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(jsonl, { root: sessionsRoot, compression: 'none' });
  await ctx.plugin(PersistedSessionDataService);
  await ctx.plugin(SessionStore);
  await ctx.plugin(ToolsService);
  await ctx.plugin(nativeRegistry);
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(localFs, { cwd: realWorkspace });
  await ctx.plugin(WorkingDirectoryService, { defaultDirectory: realWorkspace });
  await ctx.plugin(AgentLoop, {});

  const parentHandle = await ctx.agents.create({
    sessionId: SessionId('parent-ephemeral-test'),
    meta: { cwd: realWorkspace },
  });
  t.after(() => parentHandle.dispose());

  parentHandle.agent.session.append('workspace-root/change', { cwd: realWorkspace });
  await ctx.sessions.flush(parentHandle.agent.session);
  const sessionFiles = () => readdirSync(sessionsRoot, { recursive: true }).sort();
  const before = sessionFiles();
  assert.ok(before.length > 0);
  let observedChildId: string | undefined;
  let observedChildEvents = 0;
  const fakePool = {
    policy: (id: string) => {
      const agent = ctx.agents.get(SessionId(id));
      assert.ok(agent);
      const events: readonly { type: string; data: unknown }[] = agent.session.readonlyView().snapshotEvents();
      if (id !== parentHandle.agent.id) {
        observedChildEvents = events.length;
        assert.deepEqual(events.find(e => e.type === 'sandbox/mode')?.data, { mode: 'read-only', source: 'delegation' });
        assert.deepEqual(events.find(e => e.type === 'approval/policy')?.data, { policy: 'never', source: 'delegation' });
      }
      return {
        sessionId: id,
        workspaceRoot: agent.session.header.cwd,
        mode: 'read-only',
        preset: 'read-only',
        approval: 'never' as const,
      };
    },
    runDelegatedPrompt: async (
      accountId: string,
      model: string,
      _prompt: string,
      authority: () => { sessionId: string; workspaceRoot: string; mode: string; approval: string },
    ) => {
      const p = authority();
      observedChildId = p.sessionId;
      assert.equal(p.workspaceRoot, realChildCwd);
      assert.equal(p.mode, 'read-only');
      assert.equal(p.approval, 'never');
      if (_prompt === 'stop parent') {
        await ctx.parallel('workspace/session-stop', { sessionIds: [SessionId('unrelated')] });
        authority();
        await ctx.parallel('workspace/session-stop', { sessionIds: [parentHandle.agent.id] });
        authority();
      }
      return { accountId, model, cwd: p.workspaceRoot, text: 'ok', acpSessionId: 'acp-ephemeral' };
    },
  } as unknown as AcpSessionPool;

  const { runReadOnly } = registerDelegation(ctx, fakePool);
  const receipt = await runReadOnly({
    parent: parentHandle.agent,
    accountId: 'acct-1',
    model: 'gemini-4-neon',
    cwd: realChildCwd,
    prompt: 'inspect sub',
    signal: new AbortController().signal,
  });

  assert.equal(receipt.text, 'ok');
  assert.ok(observedChildId && observedChildId !== parentHandle.agent.id);
  assert.equal(observedChildEvents, 2); // sandbox/mode + approval/policy
  assert.equal(ctx.agents.get(SessionId(observedChildId)), undefined);
  assert.deepEqual(sessionFiles(), before);
  const firstChild = observedChildId;
  await assert.rejects(runReadOnly({
    parent: parentHandle.agent, accountId: 'acct-1', model: 'gemini-4-neon',
    cwd: realChildCwd, prompt: 'stop parent', signal: new AbortController().signal,
  }), { name: 'AbortError' });
  assert.notEqual(observedChildId, firstChild);
  assert.equal(ctx.agents.get(SessionId(observedChildId)), undefined);
  assert.deepEqual(sessionFiles(), before);
});

test('reclaimOrphanWorktreeArtifacts cleans only expired unreferenced markers/seals and preserves active/protected entries', t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'oct-hygiene-wt-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state');
  const wtBase = join(stateDir, 'worktrees');
  const aiMarkers = join(stateDir, 'ai-covered-worktrees');
  const manualMarkers = join(stateDir, 'manual-merge-retained');
  mkdirSync(wtBase, { recursive: true });
  mkdirSync(aiMarkers, { recursive: true });
  mkdirSync(manualMarkers, { recursive: true });

  const now = Date.now();
  const oldSec = (now - 3 * 60 * 60_000) / 1000;
  const freshSec = (now - 5 * 60_000) / 1000;

  // Live worktree on disk
  const liveWt = join(wtBase, 'lar-111111111111');
  mkdirSync(liveWt);
  const stLive = lstatSync(liveWt, { bigint: true });
  const liveKey = createHash('sha256')
    .update(JSON.stringify([realpathSync.native(liveWt), `${stLive.dev}/${stLive.ino}`]))
    .digest('hex');

  // Tracked-run worktree (missing on disk but still in tracker)
  const trackedPath = join(wtBase, 'lar-222222222222');
  const trackedKey = createHash('sha256')
    .update(JSON.stringify([trackedPath, '99/888']))
    .digest('hex');

  const quarantineId = 'lar-555555555555';
  const moved = join(wtBase, '.manual-cleanup-staging', quarantineId);
  mkdirSync(moved, { recursive: true });
  const movedStat = lstatSync(moved, { bigint: true });
  const quarantineKey = createHash('sha256')
    .update(JSON.stringify([join(wtBase, quarantineId), `${movedStat.dev}/${movedStat.ino}`]))
    .digest('hex');
  const protectedMarker = join(manualMarkers, quarantineKey);
  mkdirSync(protectedMarker);
  utimesSync(protectedMarker, oldSec, oldSec);
  const linkedMarker = join(manualMarkers, 'e'.repeat(64));
  symlinkSync(protectedMarker, linkedMarker, 'dir');

  const orphanKeyOld = 'a'.repeat(64);
  const orphanKeyFresh = 'b'.repeat(64);
  const orphanKeyNonEmpty = 'c'.repeat(64);
  const orphanManualOld = 'd'.repeat(64);

  for (const dir of [
    join(aiMarkers, liveKey),
    join(aiMarkers, trackedKey),
    join(aiMarkers, orphanKeyOld),
    join(aiMarkers, orphanKeyFresh),
    join(aiMarkers, orphanKeyNonEmpty),
    join(manualMarkers, orphanManualOld),
  ]) {
    mkdirSync(dir);
  }
  writeFileSync(join(aiMarkers, orphanKeyNonEmpty, 'keep.txt'), 'not empty');

  for (const dir of [
    join(aiMarkers, liveKey),
    join(aiMarkers, trackedKey),
    join(aiMarkers, orphanKeyOld),
    join(aiMarkers, orphanKeyNonEmpty),
    join(manualMarkers, orphanManualOld),
  ]) {
    utimesSync(dir, oldSec, oldSec);
  }
  utimesSync(join(aiMarkers, orphanKeyFresh), freshSec, freshSec);

  // Legacy seals
  const liveSeal = join(wtBase, '.opencode-owned-lar-111111111111');
  const orphanSealOld = join(wtBase, '.opencode-owned-lar-999999999999');
  const orphanSealFresh = join(wtBase, '.opencode-owned-lar-888888888888');
  for (const f of [liveSeal, orphanSealOld, orphanSealFresh]) writeFileSync(f, '{}');
  utimesSync(liveSeal, oldSec, oldSec);
  utimesSync(orphanSealOld, oldSec, oldSec);
  utimesSync(orphanSealFresh, freshSec, freshSec);

  const runs: LocalAgentRunSnapshot[] = [{
    runId: 'lar-222222222222',
    phase: 'completed',
    canCancel: false,
    category: 'deep',
    description: 'tracked',
    readOnly: false,
    background: true,
    startedAt: now,
    updatedAt: now,
    turns: 1,
    events: [],
    worktree: {
      path: trackedPath,
      directoryIdentity: '99/888',
      branch: 'octopus/lar-222222222222',
      baseBranch: 'main',
      baseCommit: '0'.repeat(40),
      repoRoot: join(base, 'repo'),
      status: 'merged',
    },
  }];

  const res = reclaimOrphanWorktreeArtifacts(wtBase, runs, now, 60 * 60_000);
  assert.equal(res.markersRemoved, 2);
  assert.equal(res.sealsRemoved, 1);

  assert.equal(existsSync(protectedMarker), true);
  assert.ok(lstatSync(linkedMarker).isSymbolicLink());
  assert.equal(existsSync(join(aiMarkers, liveKey)), true);
  assert.equal(existsSync(join(aiMarkers, trackedKey)), true);
  assert.equal(existsSync(join(aiMarkers, orphanKeyFresh)), true);
  assert.equal(existsSync(join(aiMarkers, orphanKeyNonEmpty)), true);
  assert.equal(existsSync(join(aiMarkers, orphanKeyOld)), false);
  assert.equal(existsSync(join(manualMarkers, orphanManualOld)), false);

  assert.equal(existsSync(liveSeal), true);
  assert.equal(existsSync(orphanSealFresh), true);
  assert.equal(existsSync(orphanSealOld), false);
});
