import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, linkSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { OPENCODE_ELF_SHA256, bindOpenCodeCli, pinOpenCodeCli } from '../src/adapter/engines/opencode/pinned-cli.ts';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import type {} from '@deepseek-ai/dsh-user-approval';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { hostPackageSources, VERIFIED_DSH } from '../src/adapter/dsh/reviewed-coverage.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { sessionDirectory } from '../src/adapter/engines/opencode/session-state.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { NativeHarness } from './helpers.ts';

const modelRef = { id: 'deepseek-v4.1-flash-free', providerID: 'opencode' };
const model = 'opencode/' + modelRef.id;
const selected = JSON.stringify({ ...modelRef, variant: 'default' });
const history = 'SYNTHETIC-SKILL-AND-TOOL-HISTORY';
const other = 'UNRELATED-PRIVATE-ROW';
const args = { agent: 'opencode', category: 'scout', prompt: 'Inspect', description: 'Offline', run_in_background: false };

// Materialized 2.5.1 columns used by the projector. Real SQLite, including
// committed WAL frames, unrelated session rows and a credential canary.
function schema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT,time_created INTEGER,time_updated INTEGER,sandboxes TEXT);
    CREATE TABLE session_v2(id TEXT PRIMARY KEY,project_id TEXT REFERENCES project(id),slug TEXT,directory TEXT,
      version TEXT, model TEXT,time_created INTEGER,time_updated INTEGER,permission TEXT,metadata TEXT,
      parent_id TEXT,workspace_id TEXT,fork_session_id TEXT,fork_boundary TEXT);
    CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT REFERENCES session_v2(id),type TEXT,
      seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE session_part(message_id TEXT REFERENCES session_message(id),session_id TEXT,ordinal INTEGER,
      type TEXT,call_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY, seq INTEGER, owner_id TEXT);
    CREATE TABLE credential(value TEXT);
    CREATE TABLE session_inbox(session_id TEXT);
    CREATE TABLE blob_ref(session_id TEXT);
  `);
}
function append(db: DatabaseSync, id: string, text: string, answer: string) {
  const seq = Number(db.prepare('SELECT seq FROM event_sequence WHERE aggregate_id=?').get(id)?.seq ?? -1) + 1;
  const last = db.prepare('SELECT max(seq) AS last FROM session_message WHERE session_id=?').get(id)!.last;
  if (last !== null) assert.ok(seq > Number(last));
  db.prepare('INSERT OR REPLACE INTO event_sequence VALUES (?,?,NULL)').run(id, seq + 1);
  const add = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,1,1,?)');
  add.run(id + 'u' + seq, id, 'user', seq, JSON.stringify({ text }));
  add.run(id + 'a' + seq, id, 'assistant', seq + 1, JSON.stringify({ model: modelRef, time: { completed: 1 } }));
  db.prepare("INSERT INTO session_part VALUES (?,?,0,'text',NULL,1,1,?)").run(id + 'a' + seq, id, JSON.stringify({ text: answer }));
}
function database(path: string, action: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(path);
  // Commit each synthetic CLI operation once, including all schema and seed rows.
  try {
    db.exec('BEGIN');
    action(db);
    db.exec('COMMIT');
  } finally { db.close(); }
}

async function fixture(t: TestContext, cli?: { command: string; model: string; session: (input: SandboxSession) => ReturnType<typeof exchange> }) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  const { ctx } = h;
  let router: TeamRouter | undefined;
  t.after(async () => { await router?.stop(); await h.close(); });
  const installed = hostPackageSources(ctx).find(req => {
    try { return req('@deepseek-ai/dsh-user-approval/package.json').version === VERIFIED_DSH; } catch { return false; }
  });
  if (!installed) { t.skip('Set DSH_INSTALL_DIR for RC.2 native approval'); return; }
  h.fibers.push(await ctx.plugin(installed('@deepseek-ai/dsh-user-approval').default));
  const requests: string[] = [], trace: string[] = [], prompts: string[] = [], dataDirs: string[] = [];
  const hooks = { mode: '', decide: async () => 'allowed-once', beforePrompt: () => {},
    afterFork: (_db: DatabaseSync, _child: string) => {} };
  ctx.on('approval/request', async request => {
    requests.push(JSON.stringify([request.toolName, request.callId, request.reason, request.displayReason]));
    return await hooks.decide() as 'allowed-once';
  });
  const routing = createDefaultRoutingConfig();
  const cfg = routing.localAgents = createDefaultLocalAgentsConfig();
  cfg.agents.opencode = { enabled: true, command: cli?.command ?? process.execPath };
  let childNumber = 0;
  // Only the CLI peer is simulated. Drive the registered native definition,
  // the real adapter, JSON-RPC framing and all three isolated directories.
  async function session(input: SandboxSession) {
    const { mode } = hooks;
    const { dataDir, forkStage } = input;
    const dbPath = join(dataDir ?? h.directory, 'opencode.db');
    if (forkStage) {
      assert.ok(dataDir);
      dataDirs.push(dataDir);
      assert.equal(input.mcp, undefined);
      assert.equal(input.identity, undefined);
      assert.equal(input.turnSkill, undefined);
      if (forkStage !== 'schema') {
        assert.deepEqual(readdirSync(dataDir), ['opencode.db']);
        assert.equal(readFileSync(dbPath).includes(other), false);
      }
    }
    const stdout = new PassThrough(), stderr = new PassThrough();
    const send = (body: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
    const currentValue = mode === 'model' && forkStage === 'fork' ? 'wrong' : model;
    const configOptions = [{ id: 'model', type: 'select', currentValue, options: [{ value: model }] }];
    function handle(line: string) {
      const { method, params, id } = JSON.parse(line);
      if (dataDir) trace.push(method);
      const sessionId = input.thread ?? 'ses_parent';
      const update = (sessionUpdate: string, text: string, messageId: string) => send({ method: 'session/update',
        params: { sessionId, update: { sessionUpdate, messageId, content: { type: 'text', text } } } });
      if (method === 'initialize') return send({ id, result: { protocolVersion: 1,
        agentInfo: { name: 'OpenCode', version: mode === 'version' ? '2.5.2' : '2.5.1' },
        agentCapabilities: { loadSession: mode !== 'no-load', sessionCapabilities: { list: {}, fork: mode === 'no-fork' ? false : {} } } } });
      if (method === 'session/list') {
        assert.equal(forkStage, 'schema');
        database(dbPath, schema);
        return send({ id, result: { sessions: [] } });
      }
      if (method === 'session/new') {
        assert.equal(forkStage, undefined);
        if (dataDir) {
          database(dbPath, db => {
            schema(db);
            db.exec(`INSERT INTO project VALUES ('p','/workspace',1,1,'${other}');
              INSERT INTO session_v2(id,project_id,slug,directory,version,model,time_created,time_updated,permission,metadata)
              VALUES ('ses_parent','p','slug','/workspace','2.5.1','${selected}',1,1,'${other}','${other}'),
                     ('ses_foreign','p','${other}','/workspace','2.5.1','${selected}',1,1,NULL,NULL);
              INSERT INTO credential VALUES ('${other}')`);
            append(db, 'ses_foreign', other, other);
          });
          writeFileSync(join(dataDir, 'auth.json'), other);
        }
        return send({ id, result: { sessionId, configOptions } });
      }
      if (method === 'session/fork') {
        assert.deepEqual(params, { sessionId: 'ses_parent', cwd: '/workspace', mcpServers: [] });
        if (mode === 'empty') return send({ id, error: { code: -32602, message: other } });
        if (mode === 'hang') return;
        const next = 'ses_branch_' + ++childNumber;
        database(dbPath, db => {
          assert.equal(db.prepare('SELECT count(*) n FROM session_v2').get()!.n, 1);
          assert.equal(db.prepare('SELECT permission FROM session_v2').get()!.permission, null);
          const last = db.prepare('SELECT id FROM session_message ORDER BY seq DESC LIMIT 1').get()!.id;
          db.prepare(`INSERT INTO session_v2 SELECT ?,project_id,slug,directory,version,model,time_created,time_updated,
            permission,metadata,NULL,NULL,?,? FROM session_v2`).run(next, mode === 'wrong-parent' ? 'other' : sessionId, JSON.stringify({ type: 'through', messageID: last }));
          db.prepare("INSERT INTO session_message SELECT 'new_'||id,?,type,seq,time_created,time_updated,data FROM session_message").run(next);
          db.prepare("INSERT INTO session_part SELECT 'new_'||message_id,?,ordinal,type,call_id,time_created,time_updated,data FROM session_part").run(next);
          db.prepare('INSERT INTO event_sequence SELECT ?,seq,NULL FROM event_sequence WHERE aggregate_id=?').run(next, sessionId);
          hooks.afterFork(db, next);
          if (mode === 'changed') db.prepare("UPDATE session_message SET data='{}' WHERE session_id=?").run(next);
        });
        return send({ id: mode === 'wrong-id' ? 88 : id, result: { sessionId: mode === 'same' ? sessionId : next,
          ...(mode === 'directory' && { cwd: '/other' }), configOptions } });
      }
      if (method === 'session/load') {
        assert.deepEqual(params, { sessionId, cwd: '/workspace', mcpServers: [] });
        database(dbPath, db => {
          if (sessionId !== 'ses_parent') assert.equal(db.prepare('SELECT COUNT(*) n FROM session_v2').get()!.n, 1);
          const first = db.prepare("SELECT data FROM session_message WHERE session_id=? AND type='user' ORDER BY seq LIMIT 1").get(sessionId);
          assert.ok(String(first?.data).includes(history));
          for (const msg of db.prepare('SELECT id,type FROM session_message WHERE session_id=? ORDER BY seq').all(sessionId)) {
            if (msg.type === 'user') update('user_message_chunk', history, String(msg.id));
            else if (msg.type === 'assistant' && mode !== 'no-history') update('agent_message_chunk', 'old answer', mode === 'bad-replay' ? 'unknown' : String(msg.id));
          }
        });
        return send({ id, result: { configOptions, ...(mode === 'load-id' && { sessionId: 'ses_parent' }) } });
      }
      if (method === 'session/set_config_option') {
        assert.equal(params.value, model);
        if (forkStage) hooks.beforePrompt();
        return send({ id, result: { configOptions } });
      }
      if (method === 'session/prompt') {
        assert.equal(params.sessionId, sessionId);
        prompts.push(params.prompt[0].text);
        if (mode === 'cancel') return;
        if (mode === 'failed') return send({ id, error: { code: -32603, message: other } });
        const answer = sessionId === 'ses_parent' ? 'parent answer' : 'branch answer';
        database(dbPath, db => append(db, sessionId, params.prompt[0].text, answer));
        if (input.thread) update('agent_message_chunk', history, input.forkReplay?.assistant ?? 'new_ses_parenta0');
        update('agent_message_chunk', answer, 'new');
        return send({ id, result: { stopReason: 'end_turn' } });
      }
      if (method === 'session/cancel') return send({ id: id ?? 4, result: { stopReason: 'cancelled' } });
      assert.fail(method);
    }
    const stdin = new Writable({ write(line, _, done) {
      queueMicrotask(() => { handle(String(line)); done(); });
    } });
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    try { return await exchange(child as unknown as ChildProcessWithoutNullStreams, input.signal, input); }
    finally { stdin.destroy(); stdout.destroy(); stderr.destroy(); }
  }
  router = new TeamRouter(ctx, { routing: createVolatile(routing), stateDir: h.directory, localAgentExecution: { wakeOnResult: false } } as never);
  const adapter = createOpenCodeAdapter(h.directory, cli?.session ?? session);
  const { tracker, adapterRegistry: registry } = router.localAgents;
  for (const id of ['codex', 'agy']) t.mock.method(registry.get(id), 'probe', async () => ({ id, enabled: false, available: false, models: [] }));
  t.mock.method(registry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(registry.get('opencode'), 'executeTurn', request =>
    adapter.executeTurn(hooks.mode === 'hang' ? { ...request, timeoutMs: 120 } : request));
  await router.start();
  const owner = await h.lead();
  owner.session.append('turn/start', { turn: 1 });
  let sequence = 0;
  async function dispatch(extra: object, id = 'call-' + ++sequence, caller = owner, step: ToolStep | null = ToolStep.capture(ctx.tools, caller)) {
    const batch = await ctx.tools.execute({ agent: caller, ...(step && { toolStep: step }), signal: h.signals.signal,
      calls: [{ type: 'tool-call', name: 'local_agent_delegate', id: ToolCallId(id), arguments: JSON.stringify({ ...args, ...extra }) }] });
    const result = batch.results[0]!.result;
    assert.doesNotMatch(JSON.stringify(result), new RegExp(other));
    if (result.isError) throw new Error(result.error.message);
    return result.value as any;
  }
  const parent = await dispatch({ prompt: history, ...(cli && { model: cli.model }) });
  const fork = { fork_run_id: parent.runId };
  const root = join(h.directory, 'opencode');
  const dir = (id: string) => sessionDirectory(root, String(owner.id), id);
  const parentPath = join(dir(parent.runId), 'db', 'opencode.db');
  trace.length = prompts.length = 0;
  return { parent, fork, trace, dataDirs, requests, prompts, hooks, dispatch, h, owner, ctx, router, tracker, root, dir, parentPath };
}

test('native one-time approval, WAL, isolated fork, repeated call, durable results and independent resume', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { parent, fork, trace, requests, prompts, dispatch, owner, h, tracker, parentPath, dir } = f;
  // Historical grant evidence may describe an actual share, never a token.
  tracker.updateMeta(parent.runId, { evidence: { ...parent.evidence,
    openCodeGrant: { teamQueries: ['team_task_get'], skillSent: true } } });
  const original = tracker.get(parent.runId);
  const db = new DatabaseSync(parentPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  db.exec("UPDATE session_v2 SET slug='wal-only' WHERE id='ses_parent'");
  const files = [parentPath, parentPath + '-wal', parentPath + '-shm', join(dir(parent.runId), 'session.json')];
  const before = files.map(path => readFileSync(path));
  let child;
  try {
    child = await dispatch(fork, 'same-call');
    assert.deepEqual(files.map(path => readFileSync(path)), before);
  } finally { db.close(); }
  assert.notEqual(parent.runId, child.runId);
  assert.notEqual(child.threadId, parent.threadId);
  assert.equal(child.continuationMode, 'forked_thread');
  assert.equal(child.turn, 1);
  assert.equal(child.response, 'branch answer');
  assert.deepEqual(child.evidence.openCodeGrant, { skillSent: false });
  assert.deepEqual(child.evidence.openCodeFork, { runId: parent.runId, turn: 1 });
  assert.deepEqual(tracker.get(parent.runId), original);
  assert.deepEqual(trace, ['initialize', 'session/list', 'initialize', 'session/fork', 'initialize', 'session/load',
    'session/set_config_option', 'session/prompt']);
  assert.equal(new Set(f.dataDirs).size, 3);
  assert.ok(!existsSync(f.dataDirs[0]!) && !existsSync(f.dataDirs[1]!));
  assert.equal(f.dataDirs[2], join(dir(child.runId), 'db'));
  database(join(dir(child.runId), 'db', 'opencode.db'), copy => assert.equal(copy.prepare('SELECT slug FROM session_v2').get()!.slug, 'wal-only'));
  assert.doesNotMatch(JSON.stringify([child, prompts, requests]), new RegExp(history));
  assert.equal((await dispatch(fork, 'same-call')).runId, child.runId);
  await assert.rejects(dispatch({ fork_run_id: child.runId }, 'same-call'), /opencode_session_mismatch/);
  await assert.rejects(dispatch(fork, 'call-1'), /opencode_session_mismatch/);
  assert.equal(requests.length, 1);
  for (const part of [model, parent.runId, 'same-call', '技能', '工具结果', '私有资料', '再次发送', '无法撤回']) assert.ok(requests[0]!.includes(part));
  assert.equal(prompts.length, 1);
  assert.equal(trace.filter(m => m === 'session/fork').length, 1);
  const resumed = await dispatch({ resume_run_id: child.runId });
  assert.equal(resumed.turn, 2);
  assert.equal(resumed.threadId, child.threadId);
  assert.equal((await dispatch({ resume_run_id: parent.runId })).threadId, parent.threadId);
  tracker.flushToDisk();
  const restored = new LocalAgentRunTracker({ storagePath: join(h.directory, 'local-agent-runs.json') });
  assert.deepEqual(restored.admittedCall(String(owner.id), 'same-call'), { runId: child.runId, turn: 1 });
  const decision = restored.get(child.runId)?.routeDecision!;
  assert.equal(decision.source, 'standard');
  assert.equal(decision.selectionMode, 'requested-once');
  assert.deepEqual(decision.requested, ['agent']);
  assert.equal(decision.writeBoundary, 'read-only');
  assert.deepEqual(decision.chosen, { agent: 'opencode', model: parent.model, accountPinned: false });
  assert.equal(decision.difficulty, undefined);
  assert.equal(restored.turnResult(child.runId, 1)?.response, 'branch answer');
  assert.equal(restored.turnResult(parent.runId, 1)?.response, 'parent answer');
  assert.equal(restored.turnResult(child.runId, 2)?.evidence?.openCodeFork, undefined);
  assert.ok(tracker.delete(parent.runId));
  assert.equal((await dispatch({ resume_run_id: child.runId })).turn, 3);
});

test('only a live native owner can explicitly request the fixed anonymous text fork', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { dispatch, owner, parent, fork, h, requests, trace, tracker } = f;
  for (const extra of [
    { fork_run_id: '' }, { fork_run_id: ' ' }, { agent: undefined }, { agent: 'codex' }, { model }, { model: '' },
    { cwd: h.directory }, { read_paths: ['.'] }, { image_paths: ['file'] }, { accountId: 'named' }, { account_id: '' },
    { worktree: true }, { skillName: 'review' }, { fast: true }, { effort: 'high' }, { resume_run_id: parent.runId },
    { resume_run_id: '' }, { constraints: { requiresMcpBridge: true } }, { constraints: { writeMode: 'workspace-write' } },
  ]) await assert.rejects(dispatch({ ...fork, ...extra }));
  await assert.rejects(dispatch(fork, 'no-step', owner, null));
  const otherRoot = await h.lead('other');
  await assert.rejects(dispatch(fork, 'other', otherRoot));
  await assert.rejects(dispatch(fork, 'wrong-step', owner, ToolStep.capture(h.ctx.tools, otherRoot)));
  const snapshot = tracker.get(parent.runId)!;
  for (const change of [
    { readOnly: false }, { cwd: '/' }, { agent: 'agy' }, { threadId: 'ses_other' },
    { evidence: { ...snapshot.evidence!, accountId: 'named' } }, { cliModel: 'opencode/big-pickle' },
    { accountId: 'named' },
  ]) {
    tracker.updateMeta(parent.runId, change);
    await assert.rejects(dispatch(fork));
    tracker.updateMeta(parent.runId, { agent: snapshot.agent!, readOnly: true, cwd: snapshot.cwd!, threadId: parent.threadId,
      cliModel: snapshot.cliModel!, evidence: snapshot.evidence! });
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(trace, []);
  assert.equal(tracker.list().length, 1);
});

test('active, failed and empty source turns never ask for approval', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { parent, fork, requests, trace, tracker, dispatch } = f;
  for (const phase of ['failed', 'completed'] as const) {
    const next = tracker.prepareResume(parent.runId, 'follow up')!;
    await assert.rejects(dispatch(fork));
    tracker.updateMeta(parent.runId, { evidence: parent.evidence });
    tracker.finish(parent.runId, { phase, response: '' }, next.turn);
    await assert.rejects(dispatch(fork));
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(trace, []);
});

test('one-time approval is bound to its call and exact source turn, including concurrent repeats and disabled prompts', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { dispatch, hooks, requests, ctx, owner, tracker, fork, trace, parent } = f;
  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    hooks.decide = async () => outcome;
    await assert.rejects(dispatch(fork), /one-time host approval/);
  }
  const gate = Promise.withResolvers<void>();
  hooks.decide = async () => { await gate.promise; return 'allowed-once'; };
  const pending = dispatch(fork, 'concurrent');
  await t.waitFor(() => assert.equal(requests.length, 4));
  await assert.rejects(dispatch(fork, 'concurrent'));
  assert.equal(requests.length, 4);
  const resumed = await dispatch({ resume_run_id: parent.runId });
  assert.equal(resumed.turn, 2);
  trace.length = 0;
  gate.resolve();
  await assert.rejects(pending, /opencode_session_mismatch/);
  assert.equal(tracker.list().length, 1);
  hooks.decide = async () => 'allowed-once';
  ctx.approval.setPolicy(owner, 'never');
  await assert.rejects(dispatch(fork), /one-time host approval/);
  assert.equal(requests.length, 4);
  assert.deepEqual(trace, []);
  assert.equal(owner.session.snapshotEvents().filter(ev => ev.type === 'approval/asked').length, 4);
});

// Static 2.5.1 hook text. No binary, user profile or CLI process needed by this fixture.
const noticeText = `<fork-notice>
This conversation is a fork of another conversation, copied up to the previous message. The original conversation keeps going on its own and may be active right now, as may other forks of it.
- Work started before the fork belongs to the original: background subagents, background shells, schedules, and follow-ups promised there. Their results and notifications go to the original, never here, and you can't continue those subagents. Don't wait for them, redo them, or report their results as yours; if it matters, check what already happened (files, git, PRs, CI).
- Files, repositories, branches and external services are shared with the original. Before changing something the original was working on (its uncommitted changes, branches, worktrees, PRs, deploys, messages), check its current state, and put work that diverges from it on a new branch or worktree.
- Otherwise work normally: new tasks need no extra checks, branches or questions.
- If it's unclear whether this fork or the original should do something, ask.
</fork-notice>`;
const noticePayload = { text: noticeText, description: 'Fork notice' };
function addNotice(db: DatabaseSync, thread: string) {
  db.exec(`DROP TABLE session_inbox;
    CREATE TABLE session_inbox(session_id TEXT,id TEXT,type TEXT,delivery TEXT,wake_on_restart INTEGER,payload TEXT)`);
  db.prepare("INSERT INTO session_inbox VALUES (?,?,'synthetic','steer',0,?)")
    .run(thread, 'msg_fork_notice_' + thread, JSON.stringify(noticePayload));
}

function addControls(db: DatabaseSync) {
  db.exec(`UPDATE session_message SET seq=seq+5 WHERE session_id='ses_parent';
    UPDATE event_sequence SET seq=12 WHERE aggregate_id='ses_parent'`);
  const add = db.prepare("INSERT INTO session_message VALUES (?,'ses_parent',?,?,1,1,?)");
  add.run('switch', 'model-switched', 1, JSON.stringify({ time: { created: 1 }, model: modelRef }));
  add.run('idle', 'idle', 12, JSON.stringify({ time: { created: 2 }, outcome: 'succeeded' }));
}

test('2.5.1 control rows and the native child notice stay outside the projected history and replay boundary', async t => {
  const f = await fixture(t);
  if (!f) return;
  database(f.parentPath, db => {
    addControls(db);
    db.exec(`UPDATE session_part SET ordinal=1 WHERE session_id='ses_parent';
      INSERT INTO session_part VALUES ('ses_parenta0','ses_parent',0,'tool','call',1,1,
        '{"state":{"status":"completed","content":[{"type":"text","text":"historical tool output"}]}}')`);
  });
  const before = readFileSync(f.parentPath);
  f.hooks.afterFork = (db, child) => {
    assert.deepEqual(db.prepare("SELECT seq FROM session_message WHERE session_id='ses_parent' ORDER BY seq")
      .all().map(row => row.seq), [5, 6]);
    assert.equal(db.prepare("SELECT seq FROM event_sequence WHERE aggregate_id='ses_parent'").get()?.seq, 12);
    const boundary = db.prepare('SELECT fork_boundary FROM session_v2 WHERE id=?').get(child);
    assert.equal(JSON.parse(String(boundary?.fork_boundary)).messageID, 'ses_parenta0');
    addNotice(db, child);
  };
  const child = await f.dispatch(f.fork);
  assert.equal(child.response, 'branch answer');
  assert.deepEqual(readFileSync(f.parentPath), before);
  const path = join(f.dir(child.runId), 'db', 'opencode.db');
  assert.equal(readFileSync(path).includes('fork-notice'), false);
  database(path, db => {
    assert.equal(db.prepare('SELECT 1 FROM session_inbox').get(), undefined);
    assert.match(String(db.prepare("SELECT data FROM session_part WHERE type='tool'").get()?.data), /historical tool output/);
    assert.deepEqual(db.prepare('SELECT seq FROM session_message ORDER BY seq').all().map(row => row.seq), [5, 6, 13, 14]);
  });
  assert.equal((await f.dispatch({ resume_run_id: child.runId })).threadId, child.threadId);
  assert.equal((await f.dispatch({ resume_run_id: f.parent.runId })).threadId, f.parent.threadId);
});

test('reject unverified control rows, assistant models, files, pending work and blobs before session/fork', async t => {
  const f = await fixture(t);
  if (!f) return;
  database(f.parentPath, addControls);
  const before = readFileSync(f.parentPath);
  const cases = [
    "UPDATE session_message SET data=json_set(data,'$.model.id','big-pickle') WHERE id='switch'",
    "UPDATE session_message SET data=json_set(data,'$.model.variant',NULL) WHERE id='switch'",
    "UPDATE session_message SET data=json_set(data,'$.previous',1) WHERE id='switch'",
    "UPDATE session_message SET data=json_set(data,'$.time.created','1') WHERE id='idle'",
    "UPDATE session_message SET data=json_set(data,'$.outcome','failed') WHERE id='idle'",
    "UPDATE session_message SET data=json_set(data,'$.outcome','interrupted') WHERE id='idle'",
    "UPDATE session_message SET data=json_set(data,'$.error','failure') WHERE id='idle'",
    "UPDATE session_message SET type='agent-switched' WHERE id='switch'",
    "UPDATE session_message SET data=json_remove(data,'$.model') WHERE id='ses_parenta0'",
    "UPDATE session_message SET data=json_set(data,'$.model.providerID','foreign') WHERE id='ses_parenta0'",
    "UPDATE session_message SET data=json_set(data,'$.model.id','big-pickle') WHERE id='ses_parenta0'",
    "UPDATE session_message SET data=json_set(data,'$.files',json_array('file')) WHERE id='ses_parentu0'",
    "UPDATE session_message SET data=json_set(data,'$.attachments',json_array('file')) WHERE id='ses_parenta0'",
    "INSERT INTO session_part VALUES ('ses_parenta0','ses_parent',1,'file',NULL,1,1,'{}')",
    `INSERT INTO session_part VALUES ('ses_parenta0','ses_parent',1,'tool',NULL,1,1,
      '{"state":{"content":[{"type":"file","uri":"file:///blocked"}]}}')`,
    "INSERT INTO session_inbox VALUES ('ses_parent')",
    "INSERT INTO blob_ref VALUES ('ses_parent')",
  ];
  for (const sql of cases) {
    writeFileSync(f.parentPath, before);
    database(f.parentPath, db => db.exec(sql));
    await assert.rejects(f.dispatch(f.fork), /opencode_(denied|model|session_mismatch)/, sql);
  }
  writeFileSync(f.parentPath, before);
  database(f.parentPath, db => addNotice(db, 'ses_parent'));
  await assert.rejects(f.dispatch(f.fork), /opencode_denied/);
  assert.ok(!f.trace.includes('session/fork') && !f.trace.includes('session/prompt'));
});

test('only one exact child-scoped native notice may be discarded, never pending work disguised as a notice', async t => {
  const f = await fixture(t);
  if (!f) return;
  for (const sql of [
    "UPDATE session_inbox SET session_id='ses_parent'", "UPDATE session_inbox SET id='msg_fork_notice_ses_parent'",
    "UPDATE session_inbox SET type='user'", "UPDATE session_inbox SET delivery='queued'",
    "UPDATE session_inbox SET wake_on_restart=1", "INSERT INTO session_inbox SELECT * FROM session_inbox",
    "UPDATE session_inbox SET payload=json_set(payload,'$.description','other')",
    "UPDATE session_inbox SET payload=json_set(payload,'$.extra',1)",
    "UPDATE session_inbox SET payload=json_set(payload,'$.text',replace(json_extract(payload,'$.text'),'original','forged'))",
    "INSERT INTO blob_ref SELECT session_id FROM session_inbox",
  ]) {
    f.hooks.afterFork = (db, child) => { addNotice(db, child); db.exec(sql); };
    await assert.rejects(f.dispatch(f.fork), /opencode_denied/, sql);
  }
  assert.ok(!f.trace.includes('session/load') && !f.trace.includes('session/prompt'));
  assert.equal(readdirSync(f.root).length, 1);
});

test('busy source, metadata drift, unsafe links, invalid WAL or corrupt DB cannot reach a fork prompt', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { parent, dispatch, dir, fork, parentPath, hooks, trace, root } = f;
  const directory = dir(parent.runId);
  const lock = new DatabaseSync(join(directory, 'lease.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    await assert.rejects(dispatch(fork), /opencode_busy/);
  } finally { lock.close(); }
  const meta = join(directory, 'session.json');
  const original = readFileSync(meta);
  hooks.decide = async () => {
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(original.toString()), accountId: 'named' }));
    return 'allowed-once';
  };
  await assert.rejects(dispatch(fork), /opencode_session_mismatch/);
  writeFileSync(meta, original);
  hooks.decide = async () => 'allowed-once';
  for (const target of [parentPath, parentPath + '-wal', parentPath + '-shm', meta, join(directory, 'lease.sqlite')]) {
    const saved = target + '.original';
    const restore = existsSync(target);
    if (restore) renameSync(target, saved);
    for (const link of [linkSync, symlinkSync]) {
      link(restore ? saved : join(directory, 'db', 'auth.json'), target);
      await assert.rejects(dispatch(fork), /opencode_session_mismatch/);
      unlinkSync(target);
    }
    if (restore) renameSync(saved, target);
  }
  assert.deepEqual(trace, []);
  database(parentPath, db => db.exec("UPDATE session_v2 SET version='2.5.2'"));
  await assert.rejects(dispatch(fork), /opencode_handshake/);
  database(parentPath, db => db.exec("UPDATE session_v2 SET version='2.5.1'"));
  database(parentPath, db => db.exec("UPDATE session_part SET data='{}' WHERE session_id='ses_parent'"));
  await assert.rejects(dispatch(fork), /opencode_session_missing/);
  writeFileSync(parentPath + '-wal', 'invalid');
  await assert.rejects(dispatch(fork));
  unlinkSync(parentPath + '-wal');
  writeFileSync(parentPath, 'corruption');
  await assert.rejects(dispatch(fork));
  assert.equal(trace.includes('session/fork'), false);
  assert.equal(trace.includes('session/prompt'), false);
  assert.deepEqual(readdirSync(root), [directory.split('/').at(-1)]);
});

test('no fallback, retry, orphan or resumable thread after invalid protocol, provenance, timeout or upstream failure', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { parent, dispatch, hooks, fork, trace, tracker, root, dir, owner } = f;
  for (const mode of ['version', 'no-load', 'no-fork', 'empty', 'same', 'wrong-id', 'wrong-parent',
    'changed', 'model', 'directory', 'load-id', 'no-history', 'bad-replay', 'hang', 'failed']) {
    hooks.mode = mode;
    trace.length = 0;
    await assert.rejects(dispatch(fork, mode), mode === 'hang' ? /opencode_timeout/ : /opencode_/);
    const { runId } = tracker.admittedCall(String(owner.id), mode)!;
    const failed = tracker.get(runId)!;
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.threadId, undefined);
    assert.equal(failed.canResume, false);
    assert.deepEqual(readdirSync(root), [dir(parent.runId).split('/').at(-1)]);
    assert.ok(!trace.includes('session/new') && !trace.includes('session/resume'));
    assert.ok(trace.filter(m => m === 'session/fork').length <= 1);
    assert.equal(trace.filter(m => m === 'session/prompt').length, mode === 'failed' ? 1 : 0);
    const before = [...trace];
    assert.equal((await dispatch({ ...fork, run_in_background: true }, mode)).replayed, true);
    assert.deepEqual(trace, before);
  }
  hooks.mode = '';
  const child = await dispatch(fork);
  assert.ok(tracker.delete(child.runId));
  assert.equal((await dispatch({ resume_run_id: parent.runId })).turn, 2);
});

test('background cancellation withdraws the child, releases both leases and leaves the parent resumable', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { parent, dispatch, hooks, fork, trace, tracker, dir } = f;
  hooks.mode = 'cancel';
  const receipt = await dispatch({ ...fork, run_in_background: true }, 'stop');
  await t.waitFor(() => assert.equal(trace.at(-1), 'session/prompt'));
  assert.equal(tracker.cancel(receipt.runId), 'requested');
  await t.waitFor(() => assert.equal(tracker.get(receipt.runId)?.phase, 'killed'));
  assert.equal(trace.at(-1), 'session/cancel');
  assert.ok(!existsSync(dir(receipt.runId)));
  hooks.mode = '';
  assert.equal((await dispatch({ resume_run_id: parent.runId })).turn, 2);
  assert.equal((await dispatch(fork)).evidence.openCodeFork.turn, 2);
});

test('revalidate the originating approval and source generation after load and immediately before submission', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { hooks, dispatch, fork, parentPath, prompts, trace, ctx, owner } = f;
  hooks.beforePrompt = () => database(parentPath, db => db.exec("UPDATE session_v2 SET slug='changed'"));
  await assert.rejects(dispatch(fork));
  hooks.beforePrompt = () => ctx.approval.setPolicy(owner, 'never');
  await assert.rejects(dispatch(fork));
  assert.equal(prompts.length, 0);
  assert.equal(trace.filter(m => m === 'session/fork').length, 2);
});

// Optional maintainer witness. Explicit argument only. No provider tunnel,
// external listener, real profile, MCP or credentials. The client runs inside
// a fresh bwrap network namespace and sees only the scripted Unix socket.
if (process.argv.includes('--offline-cli')) test('offline 2.5.1 CLI carries parent history only into its child', { timeout: 120000 }, async t => {
  const command = process.env.OPENCODE_FORK_OFFLINE_BIN!;
  assert.ok(command?.startsWith('/'), 'Set OPENCODE_FORK_OFFLINE_BIN to the absolute path of the official binary');
  await bindOpenCodeCli(command, OPENCODE_ELF_SHA256);
  const { offlineAcpLaunch, offlineForkModel: offlineModel, offlineCatalog } = await import('../scripts/fixtures/opencode-offline.mjs');
  const root = await mkdtemp(join(tmpdir(), 'fork-cli-'));
  const folder = await open(root);
  const phases: string[] = [];
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.equal(req.url, '/fixture/v1/chat/completions');
    assert.equal('opencode/' + request.model, offlineModel);
    const messages = JSON.stringify(request.messages);
    seen.push(messages);
    const content = messages.includes('CHILD-ONLY') && messages.includes(history) ? 'branch answer' : 'parent answer';
    const base = { id: 'chatcmpl-offline', created: 1, model: request.model };
    const message = { role: 'assistant', content };
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
    if (!request.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }], usage }));
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frames = [{ choices: [{ index: 0, delta: message, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { choices: [], usage }];
      res.end(frames.map(frame => 'data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', ...frame }) + '\n\n').join('') + 'data: [DONE]\n\n');
    }
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await folder.close();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(join(root, 'rules')), mkdir(join(root, 'workspace')),
    writeFile(join(root, 'hosts'), '127.0.0.1 localhost\n'),
    writeFile(join(root, 'passwd'), 'root:x:0:0:Octopus:/home/agent:/bin/sh\n')]);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen('/proc/self/fd/' + folder.fd + '/model.sock', resolve);
  });
  const session = async (input: SandboxSession) => {
    assert.equal(input.identity ?? input.mcp ?? input.turnSkill, undefined);
    const { args } = offlineAcpLaunch('probe', root, offlineModel);
    assert.ok(args.includes('--unshare-net'));
    if (input.forkStage) phases.push(input.forkStage);
    if (input.prompt) {
      args.splice(args.indexOf('--chdir'), 0, '--ro-bind', join(root, 'model.sock'), '/model.sock');
      args[args.length - 1] = args.at(-1).replace('exec /bin/opencode acp',
        'socat TCP4-LISTEN:18445,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/model.sock </dev/null >&2 & ' +
        'socat -u STDIN TCP4:127.0.0.1:18445,retry=20,interval=0.05 </dev/null && exec /bin/opencode acp');
    }
    const files = [await pinOpenCodeCli(command), await open(join(root, 'workspace')), await open(join(root, 'rules')),
      await open(input.dataDir ?? await mkdtemp(join(root, 'probe-')))];
    const child = spawn('/usr/bin/bwrap', args, { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe', ...files.map(f => f.fd)] });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      const result = await exchange(child as ChildProcessWithoutNullStreams, input.signal, input);
      // This witness does not exercise MCP discovery.
      result.declared.httpMcp = false;
      return input.catalogProbe ? { ...result, keylessCatalog: offlineCatalog(offlineModel) } : result;
    } finally {
      child.kill('SIGKILL');
      await closed;
      await Promise.all(files.map(file => file.close()));
    }
  };
  const f = await fixture(t, { command, model: offlineModel, session });
  assert.ok(f);
  const child = await f.dispatch({ ...f.fork, prompt: 'CHILD-ONLY' });
  assert.notEqual(child.threadId, f.parent.threadId);
  assert.equal(child.response, 'branch answer');
  assert.deepEqual(phases, ['schema', 'fork', 'load']);
  assert.ok(seen.some(s => s.includes('CHILD-ONLY') && s.includes(history) && s.includes('parent answer')));
  assert.equal((await f.dispatch({ resume_run_id: child.runId, prompt: 'Continue child' })).response, 'branch answer');
  seen.length = 0;
  assert.equal((await f.dispatch({ resume_run_id: f.parent.runId, prompt: 'Continue parent' })).response, 'parent answer');
  assert.ok(!seen.some(s => s.includes('CHILD-ONLY')));
});
