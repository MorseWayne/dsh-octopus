// Offline DSH Web smoke test. No credentials, user profile or external model required.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { zstdCompressSync } from 'node:zlib';
import { chromium } from 'playwright-core';
import pkg from '../package.json' with { type: 'json' };

const cli = process.env.DSH_INSTALL_DIR || join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@deepseek-ai/dsh');
assert.equal(JSON.parse(readFileSync(join(cli, 'package.json'))).version, pkg.engines.dsh);
const theme = process.env.DTR_TEST_CLAUDE_STYLE;
const archive = process.env.DTR_TEST_ARCHIVE;
const transport = process.argv.includes('--transport');
const benchmark = process.argv.includes('--bench');
const shots = process.env.DTR_TEST_SCREENSHOTS;
const questions = process.argv.includes('--question');
const probe = process.argv.includes('--probe');
const home = mkdtempSync(join(tmpdir(), 'octopus-ui-'));
const cwd = join(home, 'app');
const sessionId = 'session-' + randomUUID();
const file = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
function seed() {
  const createdAt = Date.now() - 180000;
  const workspace = randomUUID(), env = randomUUID();
  const times = { createdAt: new Date(createdAt).toISOString(), updatedAt: new Date().toISOString() };
  file(join(home, 'storages/workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: [workspace], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: { [workspace]: { title: 'atlas-web', defaultEnvironmentId: env, sessionIds: [sessionId], ...times } },
      environments: { [env]: { resources: [{ kind: 'dir', path: cwd }], ...times } },
    },
  }));
  const events = [{ type: 'session', version: 4, id: sessionId, createdAt, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }];
  const event = (type, data) => events.push({ type, data, time: createdAt + events.length * 100, seq: events.length - 1,
    ...((type.endsWith('/message') || type === 'tool/result') && { surfaceOp: 'append' }) });
  event('permission/preset', { preset: 'workspace-write' });
  event('sandbox/mode', { mode: 'workspace-write' });
  event('approval/policy', { policy: 'ask' });
  const text = value => [{ type: 'text', text: value }];
  const runId = 'lar-0123456789ab';
  let turn = 0;
  for (const type of probe ? ['user', 'question', 'result', 'other', 'stall', 'broken'] : ['user']) {
    turn++;
    const source = type === 'user' ? { kind: 'user' } : { kind: type === 'other' ? 'other' : 'octopus-local-result',
      form: 'notice', summary: 'fixture', runId, turn };
    const content = text(type === 'user' ? '修复弱网下登录重复提交的问题，保留原错误码，补上回归测试。'
      : type === 'broken' ? '{' : JSON.stringify({ type: type === 'other' ? 'result' : type, runId, turn }));
    const message = { role: 'user', id: randomUUID(), source, content };
    if (turn >= 4) event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] });
    event('turn/start', { turn });
    if (turn >= 4) event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
    event('step/start', { turn, step: 1 });
    event('user/message', message);
    const assistant = (step, content) => event('assistant/message', { turn, step, stream: [], message: {
      role: 'assistant', id: randomUUID(), source: { kind: 'model', provider: 'offline', model: 'fixture' }, content } });
    const tool = (step, call, body) => {
      const { id: callId, name } = call;
      event('tool/call', { turn, step, callId, name, arguments: call.arguments });
      event('tool/result', { turn, step, message: { role: 'tool', id: randomUUID(), source: { kind: 'tool', callId },
        name, toolCallId: callId, content: text(JSON.stringify(body)), isError: false } });
    };
    if (probe) {
      assistant(1, text(type === 'user' ? '开始排查。' : 'OK'));
      event('step/end', { turn, step: 1 });
    } else {
      const tasks = ['修复自动重试逻辑', '验证弱网重试行为', '排查重复提交原因'];
      const calls = tasks.map((description, i) => ({ type: 'tool-call', name: 'local_agent_delegate', id: 'dispatch-' + i,
        arguments: JSON.stringify({ description, prompt: description, run_in_background: true }) }));
      assistant(1, [...text('我会先查清请求为什么被重复提交，再并行修复和验证。'), ...calls]);
      for (const [i, call] of calls.entries()) tool(1, call, { status: 'background', runId: 'lar-' + String(i + 1).repeat(12),
        turn: 1, description: tasks[i], agentLabel: ['Codex','OpenCode','Antigravity'][i], readOnly: i !== 0 });
      event('step/end', { turn, step: 1 });
      const notice = (i, data) => {
        const runId = 'lar-' + String(i).repeat(12);
        return { role: 'user', id: randomUUID(), source: { kind: 'octopus-local-result', form: 'notice', summary: 'fixture', runId, turn: 1 },
          content: text(JSON.stringify({ turn: 1, runId, status: 'completed', ...data })) };
      };
      const inbox = [
        notice(3, { type: 'result', body: '超时重试会生成新的请求 ID，服务端把它当成了新请求。' }),
        notice(1, { type: 'question', pendingQuestion: { question: '手动重登也走这个入口。是否只在自动重试时复用请求 ID？' } }),
        notice(2, { type: 'stall', status: 'running', kind: 'tool-quiet', tool: 'pnpm test', silentSeconds: 65 }),
      ];
      event('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: inbox });
      event('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: inbox.length, inserted: [] });
      event('step/start', { turn, step: 2 });
      for (const message of inbox) event('user/message', message);
      if (questions) {
        const name = 'ask_user_question';
        event('request/header', { turn, step: 2, reason: 'initial', header: { config: { provider: 'offline', model: 'fixture' }, tools: [{ name, parameters: { type: 'object', properties: { timeout: {} } } }] } });
        const call = { type: 'tool-call', name, id: 'question-1', arguments: JSON.stringify({ questions: [{
          id: 'retry', header: '重试范围', question: '哪些登录请求应该复用首次请求的 ID？',
          options: [{ label: '仅自动重试', description: '手动重登视为新的请求。' }, { label: '自动重试和手动重登' }],
        }] }) };
        assistant(2, [call]);
        tool(2, call, { pending: true });
      } else assistant(2, text('重复提交的原因已经定位。我会核对手动重登的处理方式，再回复 Codex。'));
      event('step/end', { turn, step: 2 });
    }
    event('turn/end', { turn, reason: { kind: 'completed' } });
  }
  event('session/title', { title: '登录重试修复', source: { kind: 'user' }, messageSeqs: [] });
  event('session/end-seed', {});
  if (transport) {
    const root = join(home, 'storages/octopus/local-agent-runs.json');
    const name = randomUUID() + '.json';
    const source = createHash('sha256').update(JSON.stringify(['jsonl', join(home, 'sessions')])).digest('hex');
    const binding = { version: 1, header: events[0], inherited: 0, source };
    const snapshot = { runId, sessionId, description: '只读验收', phase: 'completed', turns: 1,
      agent: 'codex', agentLabel: 'Codex', readOnly: true, background: true, category: 'scout',
      startedAt: createdAt, updatedAt: createdAt + 100, finishedAt: createdAt + 100,
      pendingQuestion: { question: '是否继续检查？', askedAt: createdAt + 100, source: 'ask_coordinator' },
      events: [], transcript: [{ id: 'cmd', kind: 'tool', command: 'git status', title: 'Check files',
        toolName: 'shell', startedAt: createdAt + 1, updatedAt: createdAt + 2, status: 'completed', exitCode: 0,
        output: 'transport-fixture-output' }] };
    // Ordinary results should survive reload only when finished since the last user prompt.
    const entries = [{ runId, file: name }];
    file(join(root + '.runs', name), JSON.stringify({ binding, snapshot, turnIndex: [] }));
    for (const [i, description] of ['上轮结果', '本轮结果'].entries()) {
      const runId = 'lar-00000000000' + i;
      const finishedAt = createdAt + (i ? 1500 : 100);
      const row = { ...snapshot, runId, description, finishedAt, updatedAt: finishedAt, pendingQuestion: undefined,
        receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested' } };
      const filename = randomUUID() + '.json';
      file(join(root + '.runs', filename), JSON.stringify({ binding, snapshot: row, turnIndex: [] }));
      entries.push({ runId, file: filename });
    }
    file(root, JSON.stringify({ version: 3, runs: entries }));
  }
  const key = '--' + cwd.slice(1).replaceAll('/', '-') + '--';
  file(join(home, 'sessions', key, sessionId, 'session.lock'), '');
  file(join(home, 'sessions', key, sessionId, 'session.v4.jsonl.zstd'),
    Buffer.concat(events.map(e => zstdCompressSync(JSON.stringify(e) + '\n'))));
}

function setup() {
  mkdirSync(cwd);
  seed();
  const profile = join(home, 'profiles/web');
  const modules = join(profile, 'node_modules');
  const name = probe ? 'octopus-test-slots' : pkg.name;
  const plugin = join(modules, name);
  const dependencies = { [name]: probe ? '1.0.0' : pkg.version };
  if (probe) {
    file(join(plugin, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'lib/index.js',
      exports: { '.': './lib/index.js', './client': './lib/client.js', './package.json': './package.json' },
      dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web', inject: [] } } }));
    file(join(plugin, 'lib/index.js'), 'export function apply() {}');
    file(join(plugin, 'cordis.patch.yml'), '- insert:\n    - id: ' + name + '\n      name: ' + name + '\n');
    cpSync('test/fixtures/chat-slots.js', join(plugin, 'lib/client.js'));
  } else {
    if (archive) {
      mkdirSync(plugin, { recursive: true });
      execFileSync('tar', ['-xzf', resolve(archive), '--strip-components=1', '-C', plugin]);
      const manifest = JSON.parse(readFileSync(join(plugin, 'package.json')));
      assert.equal(manifest.name, name);
      assert.equal(manifest.engines.dsh, pkg.engines.dsh);
      dependencies[name] = manifest.version;
    } else {
      for (const path of ['lib', 'locale', 'package.json', 'cordis.patch.yml', 'icon.svg'])
        cpSync(path, join(plugin, path), { recursive: true });
    }
    symlinkSync(join(cli, 'node_modules/@deepseek-ai'), join(modules, '@deepseek-ai'));
    symlinkSync(resolve('node_modules/zod'), join(modules, 'zod'));
  }
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
  const patch = [
    { id: 'ui-settings-general', name: '@deepseek-ai/dsh-client-ui-settings-general', config: { welcomeNoticeVersion: '2026-09-28.1' } },
    { id: 'locale', name: '@deepseek-ai/dsh-client-locale', config: { preference: 'zh' } },
    { id: 'ui-theme', name: '@deepseek-ai/dsh-client-ui-theme', config: { preference: 'dark', fontSize: 14 } },
  ];
  if (theme) {
    const name = 'dsh-claude-style';
    dependencies[name] = JSON.parse(readFileSync(join(theme, 'package.json'))).version;
    cpSync(theme, join(modules, name), { recursive: true, dereference: true });
    bundles.push(name);
    patch.push({ id: 'ui-skin-claude-style', name, config: { brand: 'claude', sidebarBrand: true, typeface: 'claude',
      questionCard: true, ongoingIndicator: 'ring', processRows: 'flat', mascot: 'off', statsPosition: 'footer' } });
  }
  bundles.push(name);
  file(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-web', private: true, dependencies, dsh: { profile: { bundles } } }));
  file(join(profile, 'cordis.yml'), '[]\n');
  file(join(profile, 'cordis.patch.yml'), JSON.stringify(patch));
}

async function contracts(page) {
  const seat = name => page.locator('[data-test-seat="' + name + '"]');
  await seat('docked').waitFor();
  assert.equal(await seat('dock').innerText(), await seat('docked').innerText());
  assert.equal(await page.locator('[data-session-panel-section="octopus-test-section"]').count(), 1);
  assert.equal(await page.getByText('Native duplicate').count(), 0);
  // The sidebar can mount before the host has replayed the chat history.
  await page.locator('[data-test-notice]').nth(2).waitFor({ state: 'attached' });
  assert.deepEqual(await page.locator('[data-test-notice]').allTextContents(), ['question', 'result', 'stall']);
  assert.equal(await page.locator('[data-chat-flow-kind="turn-trigger"]').count(), 2);
  await page.getByText('Probe', { exact: true }).click();
  await seat('docked').waitFor({ state: 'hidden' });
  assert.equal(await seat('docked').count(), 1);
  await page.setViewportSize({ width: 1024, height: 768 });
  await seat('docked').waitFor({ state: 'detached' });
  await page.locator('[data-session-panel-toggle][data-running]').waitFor();
  const tab = page.locator('[data-test-tab]');
  const open = async run => {
    await page.evaluate(id => window.openTestTask(id), run);
    await tab.filter({ hasText: run }).waitFor();
    return tab.getAttribute('data-test-tab');
  };
  const first = await open('run-a');
  assert.ok(first);
  assert.equal(await open('run-b'), first);
  await tab.click();
  await tab.waitFor({ state: 'detached' });
}

let server, browser, page;
try {
  setup();
  server = spawn(process.execPath, [join(cli, 'lib/bin.js'), 'web', '--host', '127.0.0.1', '--no-open', '--port', '0'],
    { cwd, env: { HOME: home, DSH_HOME: home, LANG: 'zh_CN.UTF-8', PATH: process.env.PATH } });
  let log = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { log += chunk; });
  for (let i = 0; i < 200 && server.exitCode === null && !log.includes('http://127.0.0.1:'); i++) await sleep(100);
  const url = log.match(/http:\/\/127\.0\.0\.1:\d+[^\s]*/)?.[0];
  assert.ok(url, 'DSH Web failed to start in the temporary profile');
  browser = await chromium.launch({ executablePath: process.env.DTR_TEST_CHROME ?? '/usr/bin/google-chrome' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', locale: 'zh-CN' });
  page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(url).origin ? route.continue() : route.abort());
  if (!probe && !transport) await mockRuns(page);
  if (transport && process.argv.includes('--poll')) await page.addInitScript(() => {
    Object.defineProperty(window, 'SharedWorker', { value: undefined });
  });
  // The host can show account onboarding after the session list is ready.
  await page.addLocatorHandler(page.getByText('开始使用', { exact: true }).first(), async () => {
    await page.keyboard.press('Escape');
  });
  await page.goto(url);
  await page.getByText(/^(登录重试修复|未命名)$/).first().click();
  if (probe) await contracts(page);
  else if (transport) await storedTask(page);
  else if (benchmark) await measureChat(page);
  else if (questions) await nativeQuestion(page);
  else await collaboration(page);
  assert.deepEqual(errors, []);
  const scenario = probe ? 'DSH slot contracts' : questions ? 'Native question' : transport ? 'Stored task' : benchmark ? 'Benchmark' : 'Main chat';
  console.log(scenario, 'passed', theme ? 'Claude Style' : 'DSH');
} catch (error) {
  if (page) console.log((await page.locator("body").innerText()).slice(0, 530));
  throw error;
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill();
    for (let i = 0; i < 40 && server.exitCode === null && !server.signalCode; i++) await sleep(50);
    if (!server.signalCode && server.exitCode === null) server.kill('SIGKILL');
  }
  rmSync(home, { recursive: true, force: true });
}

async function mockRuns(page) {
  const now = Date.now();
  const base = { sessionId, turns: 1, startedAt: now - 128000, updatedAt: now, phase: 'completed', readOnly: true,
    category: 'deep', canResume: true, background: true, receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested' } };
  const runs = [
    { ...base, runId: 'lar-111111111111', agent: 'codex', agentLabel: 'Codex', description: '修复自动重试逻辑',
      readOnly: false, model: 'GPT-5.4', durationMs: 128000, finishedAt: now, pendingQuestion: {
        question: '手动重登也走这个入口。是否只在自动重试时复用请求 ID？', source: 'ask_coordinator', askedAt: now },
      worktree: { status: 'active', path: cwd + '/wt', baseCommit: 'a'.repeat(40), branch: 'octopus/login-retry', baseBranch: 'main', directoryIdentity: '1/2', repoRoot: cwd } },
    { ...base, runId: 'lar-222222222222', agent: 'opencode', agentLabel: 'OpenCode', description: '验证弱网重试行为',
      phase: 'running', startedAt: now - 91000, model: 'DeepSeek', canCancel: true, receipt: undefined },
    { ...base, runId: 'lar-333333333333', agent: 'agy', agentLabel: 'Antigravity', description: '排查重复提交原因',
      durationMs: 48000, model: 'Neon High', finishedAt: now, resultPendingTurn: 1 },
    { ...base, runId: 'lar-444444444444', description: 'Foreign', sessionId: 'other', phase: 'running' },
  ];
  // Supply deterministic snapshots and rejected mutations at the client transport boundary.
  await page.addInitScript(runs => {
    const Worker = window.SharedWorker;
    window.fixtureTasks = runs;
    window.evidenceReads = [];
    window.listStarts = 0;
    window.detailReaders = 0;
    window.maxReaders = 0;
    window.SharedWorker = class {
      constructor(url, ...args) {
        if (!String(url).includes('dsh-octopus/client.streams.js')) return new Worker(url, ...args);
        const { port1, port2 } = new MessageChannel();
        this.port = port1;
        port2.onmessage = ({ data }) => {
          if (data === 'leave') return port2.close();
          if (data === 'ping') return port2.postMessage({ type: 'alive' });
          if (data.kind !== 'list') return port2.postMessage({ type: 'end', result: 'poll' });
          window.listStarts++;
          window.publishTasks = next => {
            window.fixtureTasks = next;
            port2.postMessage({ type: 'event', event: 'snapshot', data: { runs: next } });
          };
          window.publishTasks(runs);
        };
      }
    };
    const fetch = window.fetch;
    window.fetch = function(input, ...args) {
      const url = new URL(input.url ?? input, location.href);
      if (url.pathname.endsWith('/api/octopus/runs') && url.searchParams.has('runId')) {
        const run = window.fixtureTasks.find(r => r.runId === url.searchParams.get('runId'));
        window.evidenceReads.push(run?.runId);
        if (window.rejectRun === run?.runId) return Promise.resolve(Response.json({}, { status: 403 }));
        if (!run) return Promise.resolve(Response.json({ error: 'not_found' }, { status: 404 }));
        const detail = { events: [], transcript: [], ...run };
        if (run.agent === 'opencode') detail.transcript = [{ id: 'test', kind: 'tool', status: 'running',
          toolName: 'shell', startedAt: run.startedAt, updatedAt: run.updatedAt,
          command: 'pnpm test tests/auth/retry.test.ts', output: 'RUN  tests/auth/retry.test.ts\n✓ 超时后复用请求 ID\n✓ 保留原错误码\n… 模拟弱网重连' }];
        if (run.agent === 'agy' && run.phase === 'completed') detail.taskReport = { runId: run.runId, turn: run.turns, outcome: 'completed',
          summary: '重试时重新生成请求 ID，导致服务端的幂等检查失效。',
          evidence: ['src/auth/retry.ts:84 · 每次重试都会调用 createRequestId()', 'src/auth/login.ts:42 · 手动重登也经过该入口'], gaps: [] };
        if (window.bench) {
          window.maxReaders = Math.max(window.maxReaders, ++window.detailReaders);
          args[0].signal.addEventListener('abort', () => window.detailReaders--, { once: true });
          return new Promise(resolve => setTimeout(() => resolve(Response.json({ run: detail })), 20));
        }
        return Promise.resolve(Response.json({ run: detail }));
      }
      if (url.pathname.endsWith('/api/octopus/runs/diff')) {
        const run = window.fixtureTasks.find(r => r.runId === url.searchParams.get('runId'));
        window.evidenceReads.push(url.searchParams.get('mode'));
        if (!run?.worktree) return Promise.resolve(Response.json({ error: 'not_found' }, { status: 404 }));
        const files = Array.isArray(run.evidence?.changedFiles)
          ? run.evidence.changedFiles.map(path => ({ path, additions: 4, deletions: 3, status: 'modified' }))
          : [{ path: 'src/auth/retry.ts', additions: 4, deletions: 3, status: 'modified' },
            { path: 'tests/auth/retry.test.ts', additions: 12, deletions: 2, status: 'modified' }];
        const diff = { runId: run.runId, worktree: run.worktree, mode: 'summary', diff: '', truncated: false,
          hasChanges: files.length > 0, files };
        if (window.holdDiff) return new Promise(resolve => {
          window.releaseDiff = () => resolve(Response.json({ ...diff, files: [{ ...diff.files[0], path: 'late.ts' }] }));
          args[0].signal.addEventListener('abort', () => { window.diffAborted = true; });
        });
        return Promise.resolve(Response.json(diff));
      }
      if (url.pathname.endsWith('/api/octopus/runs/queue') || url.pathname.endsWith('/api/octopus/runs/resume')) {
        window.lastAction = JSON.parse(args[0].body);
        return Promise.resolve(Response.json({ ok: false, error: 'selection_stale' }, { status: 409 }));
      }
      if (url.pathname.endsWith('/api/octopus/runs/cancel')) {
        window.stopRequests = [...(window.stopRequests || []), JSON.parse(args[0].body)];
        return Promise.resolve(Response.json({ ok: false }, { status: 409 }));
      }
      if (url.pathname.endsWith('/api/octopus/runs') && !url.searchParams.has('runId')) return Promise.resolve(Response.json({ runs: window.fixtureTasks }));
      return fetch.call(this, input, ...args);
    };
  }, runs);
}

async function collaboration(page) {
  const shot = async name => {
    if (!shots) return;
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shots, name + '.png') });
  };
  const dock = page.locator('[data-oct-dock]');
  const list = page.locator('[data-oct-list]');
  const task = i => page.locator('[data-oct-task="lar-' + String(i).repeat(12) + '"]');
  const detail = page.locator('[data-oct-detail]');
  const panel = page.locator('[data-session-panel-section="local-agents"]');
  const toggle = dock.locator('[aria-expanded]').first();
  await dock.waitFor();
  const composer = page.locator('[contenteditable="true"]:visible,textarea:visible').last();
  await composer.fill('保留原来的错误码。');
  const draft = () => composer.evaluate(el => el.value ?? el.textContent);
  assert.equal(await draft(), '保留原来的错误码。');
  await page.locator('[data-oct-notice="result"]').waitFor();
  assert.deepEqual(await page.locator('[data-oct-notice]').evaluateAll(els => els.map(e => e.dataset.octNotice)), ['result', 'question', 'stall']);
  assert.equal(await page.locator('[data-turn-trigger]').count(), 0);
  assert.deepEqual(await page.locator('[data-oct-notice] .oct-agent-icon').evaluateAll(nodes => nodes.map(n => n.dataset.agent)),
    ['agy', 'codex', 'opencode']);
  await shot('summary');
  const group = page.locator('[data-step-process] button[aria-expanded]:visible').first();
  if (!await page.locator('.dtr-tv-toggle').first().isVisible()) await group.click();
  const dispatch = page.locator('.dtr-tv-toggle').filter({ hasText: 'Codex' }).first();
  await dispatch.waitFor();
  assert.equal(await dispatch.locator('.oct-agent-icon').getAttribute('data-agent'), 'codex');
  await shot('dispatch');
  await dispatch.click();
  await page.locator('.dtr-tv [data-merge-blocked=pending_question]').waitFor();
  await shot('dispatch-open');
  await dispatch.click();
  if (await group.isVisible()) await group.click();
  await toggle.click();
  await list.waitFor();
  assert.equal(await list.locator('[data-oct-task]').count(), 3);
  assert.deepEqual(await page.evaluate(() => window.evidenceReads), []);
  await shot('expanded');
  const marks = lists => lists.locator('.oct-agent-icon').evaluateAll(nodes => nodes.map(n => n.dataset.agent));
  assert.deepEqual(await marks(list), ['codex', 'opencode', 'agy']);
  assert.equal(await list.locator('.oct-agent-icon > svg:visible').count(), 3);
  assert.equal(await list.locator('.oct-agent-icon[data-agent="opencode"] path[fill=currentColor]').count(), 1);
  await page.evaluate(() => {
    window.originalTasks = window.fixtureTasks;
    window.publishTasks(window.originalTasks.map((run, i) => i === 1
      ? { ...run, agent: 'codex', agentLabel: 'Codex CLI' }
      : i === 2 ? { ...run, agentLabel: 'Antigravity (AGY)' } : run));
  });
  await dock.locator('.oct-stack').getByText('×2').waitFor();
  assert.deepEqual(await marks(dock.locator('.oct-stack')), ['codex', 'agy']);
  assert.deepEqual(await marks(list), ['codex', 'codex', 'agy']);
  const gradients = await page.locator('.oct-agent-icon linearGradient').evaluateAll(nodes => nodes.map(n => n.id));
  assert.ok(gradients.length >= 5);
  assert.equal(new Set(gradients).size, gradients.length);
  assert.doesNotMatch(await list.innerText(), /Codex CLI|Antigravity \(AGY\)/);
  assert.equal(await list.locator('[data-oct-task]').count(), 3);
  await page.evaluate(() => window.publishTasks(window.originalTasks));
  await task(2).getByText('OpenCode').waitFor();
  // The first result has been consumed. Keep it selectable while the others finish.
  await page.evaluate(() => {
    window.publishTasks(window.originalTasks.map(run => ({ ...run, resultPendingTurn: undefined })));
  });
  await task(3).click();
  await detail.locator('[data-oct-report]').waitFor();
  await page.evaluate(() => {
    window.completed = window.originalTasks.map(run => ({
      ...run, phase: 'completed', finishedAt: Date.now(), readOnly: true, canCancel: false,
      pendingQuestion: undefined, resultPendingTurn: undefined, worktree: undefined,
      receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested' },
    }));
    window.publishTasks(window.completed);
  });
  await dock.getByText('本轮已完成 3 项').waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await detail.locator('[data-oct-report]').waitFor();
  await shot('recap');
  await toggle.click();
  await page.evaluate(() => window.publishTasks(window.completed.map(run => ({ ...run, updatedAt: Date.now() }))));
  await task(1).click();
  assert.equal(await list.locator('[data-oct-task]').count(), 3);
  assert.equal(await detail.getAttribute('data-oct-detail'), 'lar-111111111111');
  await shot('recap-open');
  await dock.getByRole('button', { name: '隐藏本轮已完成任务' }).click();
  await dock.waitFor({ state: 'detached' });
  await detail.waitFor({ state: 'detached' });
  assert.equal(await draft(), '保留原来的错误码。');
  await page.evaluate(() => window.publishTasks(window.originalTasks));
  await toggle.click();
  await dock.getByText('工作树与交付').click();
  await dock.locator('[data-merge-blocked="pending_question"]').waitFor();
  assert.equal(await dock.locator('[data-manual-merge]').count(), 0);
  await shot('review');
  await dock.locator('.oct-review').click();
  for (const i of [1, 2, 3, 1]) {
    await task(i).click();
    await detail.filter({ hasText: ['Codex', 'OpenCode', 'Antigravity'][i - 1] }).waitFor();
    assert.equal(await list.count(), 1);
    assert.equal(await detail.count(), 1);
    assert.equal(await detail.getAttribute('data-oct-detail'), 'lar-' + String(i).repeat(12));
    assert.deepEqual(await marks(detail), [['codex', 'opencode', 'agy'][i - 1]]);
    const expected = ['src/auth/retry.ts', 'pnpm test tests/auth/retry.test.ts', '幂等检查失效'];
    await detail.getByText(expected[i - 1], { exact: false }).first().waitFor();
    assert.equal((await detail.innerText()).includes('octopus/login-retry'), i === 1);
    assert.equal(await detail.locator('[data-oct-changes]').count(), Number(i === 1));
    assert.equal(await detail.locator('[data-oct-commands]').count(), Number(i === 2));
    assert.equal(await detail.locator('[data-oct-report]').count(), Number(i === 3));
    await shot('detail-' + i);
  }
  // Renewal must not revive an old tree after a selection change.
  await page.evaluate(() => { window.holdDiff = true; });
  await detail.getByRole('button', { name: /刷新/ }).click();
  await page.waitForFunction(() => !!window.releaseDiff);
  await task(2).click();
  await page.waitForFunction(() => window.diffAborted);
  await page.evaluate(() => { window.holdDiff = false; window.releaseDiff(); });
  await detail.locator('[data-oct-commands]').waitFor();
  assert.doesNotMatch(await detail.innerText(), /late.ts|login-retry/);
  // A previously visited task must not reuse a private report after rejection.
  await page.evaluate(() => { window.rejectRun = 'lar-333333333333'; });
  await task(3).click();
  await detail.getByText(/详情暂不可用/).first().waitFor();
  assert.doesNotMatch(await detail.innerText(), /幂等检查失效/);
  await page.evaluate(() => { window.rejectRun = undefined; });
  await detail.getByRole('button', { name: /刷新/ }).click();
  await detail.locator('[data-oct-report]').waitFor();
  await task(1).click();
  await detail.locator('[data-oct-changes]').waitFor();
  await toggle.click();
  assert.equal(await detail.count(), 1);
  await toggle.click();
  await dock.getByRole('button', { name: '移至侧栏' }).click();
  await panel.locator('[data-oct-list]').waitFor();
  assert.equal(await dock.count(), 0);
  assert.equal(await draft(), '保留原来的错误码。');
  await shot('overview');
  await task(2).click();
  await dock.waitFor();
  await dock.getByRole('button', { name: '移至侧栏' }).click();
  await panel.locator('[data-oct-list]').waitFor();
  await panel.locator('h2 button').click();
  await dock.waitFor();
  assert.equal(await list.count(), 1);
  await page.setViewportSize({ width: 1200, height: 768 });
  await panel.waitFor({ state: 'detached' });
  assert.equal(await list.count(), 1);
  await page.setViewportSize({ width: 1024, height: 768 });
  await task(1).click();
  await page.locator('[data-oct-side="tab"] [data-oct-detail]').waitFor();
  await task(2).click();
  assert.equal(await detail.count(), 1);
  assert.equal(await draft(), '保留原来的错误码。');
  await shot('narrow');
  await detail.getByRole('button', { name: '关闭详情' }).click();
  await detail.waitFor({ state: 'detached' });
  const stop = list.getByRole('button', { name: /停止.*验证/ });
  await stop.click();
  assert.equal(await page.evaluate(() => window.stopRequests), undefined);
  await stop.click();
  await list.getByRole('alert').waitFor();
  assert.deepEqual(await page.evaluate(() => window.stopRequests), [{ runId: 'lar-222222222222', turn: 1 }]);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.evaluate(() => window.publishTasks(window.fixtureTasks.map(run => run.agent === 'agy' ? {
    ...run, canResume: false, worktree: { status: 'handed_off', handedOffToRunId: 'lar-111111111111' },
    queuePaused: true, queuedPrompts: [{ id: 'old', prompt: '检查日志' }],
  } : run)));
  await task(3).filter({ hasText: '已交接' }).waitFor();
  await task(3).click();
  await detail.getByText('打开任务会话', { exact: false }).click();
  const queue = page.locator('.dtr-sv-queue-strip:visible');
  await queue.waitFor();
  assert.equal(await queue.getByText('继续发送队列').count(), 0);
  assert.equal(await queue.getByText('立刻插话').count(), 0);
  await queue.getByText('清空队列').click();
  await page.getByText(/队列操作未确认/).first().waitFor();
  assert.equal(await page.evaluate(() => window.lastAction.action), 'clear');
  await queue.getByRole('button', { name: '移除待发消息' }).click();
  await page.waitForFunction(() => window.lastAction.action === 'remove');
  assert.equal(await page.evaluate(() => window.lastAction.itemId), 'old');
  await shot('queue');
  await task(2).click();
  await detail.getByText('打开任务会话', { exact: false }).click();
  const textarea = page.locator('.dtr-sv-textarea:visible').last();
  await textarea.fill('保留错误码');
  await page.locator('.dtr-sv:visible').getByRole('button', { name: '立刻插话' }).last().click();
  await page.waitForFunction(() => window.lastAction.action === 'steer');
  assert.equal(await page.evaluate(() => window.lastAction.expectedTurn), 1);
  assert.equal(await textarea.inputValue(), '保留错误码');
  await page.getByText(/任务已进入新一轮/).first().waitFor();
  await page.evaluate(() => window.publishTasks(window.fixtureTasks.map(run => run.agent === 'agy' ? {
    ...run, worktree: undefined, queuePaused: false, queuedPrompts: [], canResume: true, turns: 2, resultPendingTurn: 2,
  } : run)));
  await task(3).filter({ hasText: '已返回' }).waitFor();
  await task(3).click();
  await detail.getByText('打开任务会话', { exact: false }).click();
  await page.locator('.dtr-sv:visible').getByText('刷新', { exact: true }).last().click();
  const answer = page.locator('.dtr-sv:visible').filter({ hasText: '排查重复提交原因' }).locator('textarea').first();
  await answer.fill('不改变现有错误码');
  await answer.press('Enter');
  await page.waitForFunction(() => window.lastAction.action === undefined && window.lastAction.prompt === '不改变现有错误码');
  assert.equal(await page.evaluate(() => window.lastAction.expectedTurn), 2);
  assert.equal(await answer.inputValue(), '不改变现有错误码');
  await page.evaluate(() => window.publishTasks(window.fixtureTasks.map(run => run.agent === 'agy'
    ? { ...run, turns: 3, resultPendingTurn: 3 } : run)));
  const session = page.locator('.dtr-sv:visible').filter({ hasText: '排查重复提交原因' });
  await session.getByText('刷新', { exact: true }).first().click();
  await session.getByText('在本轮使用草稿').waitFor();
  await answer.press('Enter');
  assert.equal(await page.evaluate(() => window.lastAction.expectedTurn), 2);
  await session.getByText('在本轮使用草稿').click();
  await answer.press('Enter');
  await page.waitForFunction(() => window.lastAction.expectedTurn === 3);
  assert.equal(await answer.inputValue(), '不改变现有错误码');
  await failedDismissal(page, { dock, list, toggle, shot });
  await page.evaluate(() => window.publishTasks([]));
  await dock.waitFor({ state: 'detached' });
}

async function failedDismissal(page, { dock, list, toggle, shot }) {
  const closeRightSidebar = async () => {
    const toggleRight = page.locator('[data-sidebar-right-open] [data-sidebar-right-toggle]:visible').first();
    if (await toggleRight.count()) {
      await toggleRight.click();
      await page.waitForFunction(() =>
        !document.querySelector('[data-sidebar-right-open]')
        && [...document.querySelectorAll('.dtr-sv')].every(el => getComputedStyle(el).visibility === 'hidden'));
    }
  };
  await closeRightSidebar();

  const mkWorktree = (suffix, branch) => ({
    status: 'active', path: cwd + '/wt-' + suffix, baseCommit: 'a'.repeat(40),
    branch, baseBranch: 'main', directoryIdentity: '1/' + suffix, repoRoot: cwd,
  });
  const now = Date.now();
  const codexReview = {
    sessionId, runId: 'lar-aaaaaaaaaaaa', agent: 'codex', agentLabel: 'Codex',
    description: '修复重试幂等键', phase: 'completed', turns: 1, readOnly: false,
    category: 'deep', canResume: true, background: true, model: 'GPT-5.4',
    startedAt: now - 45000, updatedAt: now - 3000, finishedAt: now - 3000, durationMs: 42000,
    receipt: { source: 'worker', delivery: 'report', acceptance: 'pending_review' },
    evidence: { writeBoundary: 'worktree', changedFiles: ['src/auth/retry.ts'] },
    worktree: mkWorktree('rev', 'octopus/retry-key'),
  };
  const makeFailed = (runId, description, suffix, changedFiles, extra = {}) => ({
    sessionId, runId, agent: 'agy', agentLabel: 'Antigravity', description,
    phase: 'failed', turns: 1, readOnly: false, category: 'deep', canResume: true,
    background: true, model: 'Neon High', startedAt: now - 40000, updatedAt: now - 2000,
    finishedAt: now - 2000, durationMs: 38000,
    evidence: { writeBoundary: 'worktree', changedFiles },
    worktree: mkWorktree(suffix, 'octopus/' + suffix),
    ...extra,
  });
  const fail1 = makeFailed('lar-bbbbbbbbbbbb', '修复超时重连状态机', 'f1', ['src/net/state.ts']);
  const fail2 = makeFailed('lar-cccccccccccc', '补充弱网取消单测', 'f2', []);

  await page.evaluate(runs => window.publishTasks(runs), [codexReview, fail1, fail2]);
  await dock.waitFor();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await list.waitFor();
  await list.locator('[data-oct-task="lar-aaaaaaaaaaaa"]').filter({ hasText: '待验收' }).waitFor();
  assert.equal(await list.locator('[data-oct-task]').count(), 3);
  assert.equal(await list.locator('.oct-task:has([data-oct-task="lar-aaaaaaaaaaaa"]) [data-oct-dismiss-failed]').count(), 0);
  const fail1Dismiss = list.getByRole('button', { name: /从面板移除失败项.*修复超时重连状态机/ });
  const fail2Dismiss = list.getByRole('button', { name: /从面板移除失败项.*补充弱网取消单测/ });
  await fail1Dismiss.waitFor();
  await fail2Dismiss.waitFor();
  assert.match((await fail1Dismiss.getAttribute('title')) ?? '', /保留改动和历史/);
  const batchBtn = dock.getByRole('button', { name: '移除失败项（2）' });
  await batchBtn.waitFor();
  assert.equal(await dock.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await shot('failed-mixed');

  // Single-row removal drops 3 -> 2 and hides the multi-item header button.
  await fail1Dismiss.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-oct-list] [data-oct-task]').length === 2);
  assert.equal(await list.locator('[data-oct-task="lar-bbbbbbbbbbbb"]').count(), 0);
  assert.equal(await list.locator('[data-oct-task="lar-aaaaaaaaaaaa"]').count(), 1);
  assert.equal(await list.locator('[data-oct-task="lar-cccccccccccc"]').count(), 1);
  assert.equal(await dock.locator('[data-oct-dismiss-failed-all]').count(), 0);

  // Resuming / new turn brings the previously dismissed failed run back.
  const fail1Rerun = { ...fail1, turns: 2, updatedAt: now + 1000, finishedAt: now + 1000 };
  await page.evaluate(runs => window.publishTasks(runs), [codexReview, fail1Rerun, fail2]);
  await batchBtn.waitFor();
  assert.equal(await list.locator('[data-oct-task]').count(), 3);

  // One click on 移除失败项（2） drops 3 -> 1 and preserves Codex 待验收.
  await batchBtn.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-oct-list] [data-oct-task]').length === 1);
  await list.locator('[data-oct-task="lar-aaaaaaaaaaaa"]').filter({ hasText: '待验收' }).waitFor();
  assert.equal(await dock.locator('[data-oct-dismiss-failed-all]').count(), 0);
  await shot('failed-after-clear');

  // Worktrees & deliveries tray still lists hidden failed worktrees and onView opens them from all.
  await dock.locator('.oct-review').click();
  const tray = dock.locator('.oct-review-tray');
  await tray.waitFor();
  const hiddenRowBtn = tray.getByRole('button', { name: '修复超时重连状态机' });
  await hiddenRowBtn.waitFor();
  await tray.getByRole('button', { name: '补充弱网取消单测' }).waitFor();
  await hiddenRowBtn.click();
  const openedSession = page.locator('.dtr-sv:visible').filter({ hasText: '修复超时重连状态机' });
  await openedSession.waitFor();
  await openedSession.locator('.dtr-sv-diff-file-head').filter({ hasText: 'src/net/state.ts' }).waitFor();
  await closeRightSidebar();
  await dock.locator('.oct-review').click();
  await list.waitFor();

  // Running and pending-question tasks never get row × and survive batch removal; narrow layout stays overflow-free.
  const running = {
    sessionId, runId: 'lar-dddddddddddd', agent: 'opencode', agentLabel: 'OpenCode',
    description: '执行回归套件', phase: 'running', turns: 1, readOnly: true,
    category: 'deep', canCancel: true, background: true, model: 'DeepSeek',
    startedAt: now - 30000, updatedAt: now,
  };
  const waiting = {
    sessionId, runId: 'lar-eeeeeeeeeeee', agent: 'codex', agentLabel: 'Codex',
    description: '等待主控确认接口', phase: 'completed', turns: 1, readOnly: true,
    category: 'deep', canResume: true, background: true, model: 'GPT-5.4',
    startedAt: now - 40000, updatedAt: now - 3000, finishedAt: now - 3000, durationMs: 37000,
    receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested' },
    pendingQuestion: { question: '是否保留旧字段？', source: 'ask_coordinator', askedAt: now - 3000 },
  };
  const fail3 = makeFailed('lar-ffffffffffff', '清理过期缓存失败', 'f3', ['src/cache.ts']);
  const fail4 = makeFailed('lar-999999999999', '生成快照失败', 'f4', []);
  await page.evaluate(runs => window.publishTasks(runs), [running, waiting, fail3, fail4]);
  await batchBtn.waitFor();
  await list.locator('[data-oct-task="lar-eeeeeeeeeeee"]').filter({ hasText: '等总控回复' }).waitFor();
  assert.equal(await list.locator('[data-oct-task]').count(), 4);
  assert.equal(await list.locator('[data-oct-dismiss-failed]').count(), 2);
  await page.setViewportSize({ width: 420, height: 768 });
  await page.waitForTimeout(100);
  assert.equal(await dock.isVisible(), true);
  assert.equal(await dock.evaluate(el => el.clientWidth > 200 && el.scrollWidth <= el.clientWidth + 1), true);
  assert.equal(await list.evaluate(el => el.clientWidth > 200 && el.scrollWidth <= el.clientWidth + 1), true);
  await shot('failed-narrow');
  await page.setViewportSize({ width: 1366, height: 768 });
  await batchBtn.click();
  await page.waitForFunction(() => document.querySelectorAll('[data-oct-list] [data-oct-task]').length === 2);
  assert.equal(await list.locator('[data-oct-task="lar-dddddddddddd"]').count(), 1);
  assert.equal(await list.locator('[data-oct-task="lar-eeeeeeeeeeee"]').count(), 1);

  // Clearing the only failed isolated-branch items hides the dock cleanly without falling back to SessionWorktrees.
  const fail5 = makeFailed('lar-888888888888', '仅失败工作树 A', 'f5', ['src/a.ts']);
  const fail6 = makeFailed('lar-777777777777', '仅失败工作树 B', 'f6', []);
  await page.evaluate(runs => window.publishTasks(runs), [fail5, fail6]);
  await batchBtn.waitFor();
  await batchBtn.click();
  await dock.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.wt-dock-shell').count(), 0);
}

async function nativeQuestion(page) {
  await page.getByText('仅自动重试', { exact: true }).first().waitFor();
  assert.equal(await page.locator('[data-oct-dock]').count(), 0);
  if (shots) {
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(shots, 'question.png') });
  }
  await page.getByText('仅自动重试', { exact: true }).first().click();
  await page.getByRole('button', { name: /提交/ }).last().waitFor();
  await page.getByText('跳过', { exact: true }).last().click();
  await page.locator('[data-oct-dock]').waitFor();
}

// Same snapshot-to-frame measure for both releases. Only the new dock supports
// in-place selection. Keep the simulated transport delay out of selection timing.
async function measureChat(page) {
  await page.waitForFunction(() => typeof window.publishTasks === 'function');
  const dock = page.locator('[data-oct-dock]');
  const legacy = process.argv.includes('--baseline');
  if (legacy) await page.locator('[data-session-panel-section="local-agents"]').waitFor();
  else await dock.locator('.oct-toggle').click();
  for (const size of [1, 3, 10]) {
    const result = await page.evaluate(async ({ size, legacy }) => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const until = async fn => {
        const start = performance.now();
        for (;;) {
          await frame();
          if (fn()) return performance.now();
          if (performance.now() - start > 5000) throw new Error('Missing benchmark update');
        }
      };
      const base = window.fixtureTasks[0];
      const template = { ...base, readOnly: true, agent: 'opencode', agentLabel: 'OpenCode', pendingQuestion: undefined,
        receipt: undefined, worktree: undefined, finishedAt: undefined, durationMs: undefined, canCancel: true };
      const rows = Array.from({ length: size + 100 }, (_, i) => ({
        ...template, runId: 'lar-' + (i + 800).toString(16).padStart(12, '0'), description: 'Task ' + i,
        phase: i < size ? 'running' : 'completed', resultPendingTurn: undefined,
      }));
      const panel = legacy ? '[data-session-panel-section="local-agents"]' : '[data-oct-list]';
      window.bench = true;
      window.publishTasks(rows);
      await until(() => document.querySelector(panel)?.textContent.includes('Task 0'));
      if (!legacy && size > 8) {
        document.querySelector('[data-oct-list] > button').click();
        await until(() => document.querySelectorAll('[data-oct-task]').length === size);
      }
      const update = [], selection = [], detail = [];
      const p95 = list => list.length ? Math.round(list.sort((a, b) => a - b)[Math.ceil(list.length * .95) - 1] * 10) / 10 : null;
      for (let n = 0; n < 35; n++) {
        const name = 'Snapshot ' + n + '.';
        rows[0] = { ...rows[0], description: name };
        const start = performance.now();
        window.publishTasks(rows);
        const shown = await until(() => document.querySelector(panel)?.textContent.includes(name));
        if (n >= 5) update.push(shown - start);
        if (legacy) continue;
        const id = rows[n % size].runId;
        const button = document.querySelector('[data-oct-task="' + id + '"]');
        const click = performance.now();
        button.click();
        const selected = await until(() => button.getAttribute('aria-pressed') === 'true' &&
          document.querySelector('[data-oct-detail]')?.dataset.octDetail === id);
        const loaded = await until(() => document.querySelector('[data-oct-commands]'));
        if (n >= 5) {
          selection.push(selected - click);
          detail.push(loaded - click);
        }
        if (size === 1) {
          document.querySelector('[data-oct-detail] .oct-line button').click();
          await until(() => !document.querySelector('[data-oct-detail]'));
        }
      }
      if (!legacy && size > 1) {
        document.querySelector('[data-oct-detail] .oct-line button').click();
        await until(() => !document.querySelector('[data-oct-detail]'));
      }
      await frame();
      return { legacy, size, history: 100, samples: update.length, updateP95: p95(update),
        selectionP95: p95(selection), detailP95: p95(detail), maxReaders: window.maxReaders,
        remaining: window.detailReaders, lists: window.listStarts };
    }, { size, legacy });
    console.log(JSON.stringify(result));
    assert.equal(result.lists, 1);
    assert.equal(result.remaining, 0);
    if (!legacy) {
      assert.equal(result.maxReaders, 1);
      assert.ok(result.selectionP95 < 100);
    }
  }
}

async function storedTask(page) {
  const read = () => page.evaluate(async () => {
    const result = await fetch(new URL('api/octopus/runs?omitEvents=1', document.baseURI));
    const { runs } = await result.json();
    return runs.map(run => [run.description, run.resumeBlocked ?? 'available']);
  });
  await page.waitForFunction(() => document.querySelector('[data-oct-notice]'));
  assert.deepEqual((await read()).sort(), ['上轮结果', '只读验收', '本轮结果'].map(title => [title, 'available']).sort());
  const toggle = page.locator('[data-oct-dock] .oct-toggle');
  await toggle.click();
  const tasks = page.locator('[data-oct-task]');
  await tasks.filter({ hasText: '本轮结果' }).waitFor();
  assert.equal(await tasks.count(), 2);
  await tasks.filter({ hasText: '只读验收' }).click();
  await page.locator('[data-oct-detail]').getByText(/transport-fixture-output/).waitFor();
  const other = await page.context().newPage();
  try {
    await other.route('**/*', route => new URL(route.request().url()).origin === new URL(page.url()).origin ? route.continue() : route.abort());
    await other.goto(page.url());
    const second = other.locator('[data-oct-dock] .oct-toggle');
    await second.waitFor({ timeout: 12000 });
    assert.equal(await second.getAttribute('aria-expanded'), 'false');
    assert.equal(await other.locator('[data-oct-detail]').count(), 0);
  } finally { await other.close(); }
  await page.bringToFront();
  await page.locator('[data-oct-detail]').getByText(/transport-fixture-output/).waitFor();
  await page.reload();
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('[data-oct-notice]').count(), 3);
  await toggle.click();
  await tasks.filter({ hasText: '本轮结果' }).waitFor();
  assert.equal(await tasks.count(), 2);
}
