import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { AccountHealthSnapshot, StatusSnapshot } from '../src/core/agy-types.ts';
import type { AgyVersionReport } from '../src/core/agy-version.ts';
import { loadStatefulUiBundle, type RecordedControl } from './fixtures/stateful-ui.ts';
import { makeAgySnapshot } from './native-ui-helpers.ts';

const entry = `
  export { AgyAccountsTab } from './src/ui/features/agy/AgyAccountsTab.tsx';
  export { AgyConfigTab } from './src/ui/features/agy/AgyConfigTab.tsx';
`;
const versionsPath = '/plugins/agy-acp/env/versions';
const modelsPath = '/plugins/agy-acp/models/refresh';
const checkedAt = new Date(2026, 2, 4, 10, 35, 17).getTime();
const version = (report: Partial<AgyVersionReport> = {}) => Response.json({
  ok: true, versions: { current: '1.2.3', latest: '1.2.3', state: 'current', checkedAt, ...report },
});
const model = { name: 'Pro model', value: 'pro-id', efforts: ['low', 'high'] };
const account: AccountHealthSnapshot = {
  id: 'biz', label: 'Work', enabled: true, hasSandboxHome: true, activeLeases: 0,
  families: {}, lastError: null, lastUsedAt: null, authMethod: 'oauth-business',
  authStatus: 'logged_in', authVerification: 'local_only',
};

function button(controls: RecordedControl[], text: string, index = 0) {
  const control = controls.filter(c => c.tag === 'button' && c.text === text)[index];
  assert.ok(control, `Missing button ${text}`);
  return control.props;
}

test('AgyAccountsTab shares one CLI check across snapshots, forces retry and ignores old binary results', async t => {
  const calls: unknown[] = [];
  const pending = Promise.withResolvers<Response>();
  const h = await loadStatefulUiBundle(entry, {
    window: {},
    fetch: async (url: string, init: RequestInit) => {
      calls.push([url, init.method, JSON.parse(String(init.body))]);
      if (calls.length === 1) return pending.promise;
      return version({ current: '1.2.2', state: 'update' });
    },
  });
  t.after(h.resetHooks);
  let status = makeAgySnapshot({ lastError: 'private raw error', accounts: [account], agentVersion: 'unrelated-version' });
  const render = (snapshot: StatusSnapshot | null = status) =>
    h.render(h.exports.AgyAccountsTab, { status: snapshot, locale: 'zh', onStatusUpdate() {} });

  render(null);
  assert.deepEqual(calls, []);
  const first = render();
  assert.match(first.html, /检查中…/);
  assert.equal(button(first.controls, '检查版本').disabled, true);
  assert.equal(button(first.controls, '检测模型').disabled, false);
  for (let i = 0; i < 3; i++) render({ ...status, updatedAt: 2000 + i, environment: { ...status.environment! } });
  await setImmediate();
  assert.deepEqual(calls, [[versionsPath, 'POST', { force: false }]]);

  status = { ...status, config: { ...status.config, agyBin: '/other/agy' } };
  render();
  await setImmediate();
  pending.resolve(version({ current: '8.0.0', state: 'ahead' }));
  await setImmediate();
  const result = render();
  assert.match(result.html, /当前 1.2.2/);
  assert.match(result.html, /官方最新 1.2.3/);
  assert.match(result.html, /有可用更新/);
  assert.match(result.html, /10:35:17/);
  assert.doesNotMatch(result.html, /8\.0\.0|unrelated-version|private raw error/);
  await button(result.controls, '检查版本').onClick();
  assert.deepEqual(calls, [
    [versionsPath, 'POST', { force: false }],
    [versionsPath, 'POST', { force: false }],
    [versionsPath, 'POST', { force: true }],
  ]);

  const environment = status.environment!;
  const installTask = environment.installTask!;
  render({ ...status, environment: { ...environment, installTask: { ...installTask, state: 'running' } } });
  assert.equal(calls.length, 3);
  status = { ...status, environment: { ...environment, installTask: { ...installTask, state: 'succeeded', finishedAt: 123 } } };
  render();
  render({ ...status, updatedAt: 5000 });
  render({ ...status, environment: { ...environment, installTask: { ...installTask, state: 'running' } } });
  render({ ...status, environment: { ...environment, installTask: { ...installTask, state: 'failed' } } });
  await setImmediate();
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3], [versionsPath, 'POST', { force: false }]);
  render({ ...status, environment: { ...environment, agyBinPath: '/resolved/bin/agy' } });
  await setImmediate();
  assert.equal(calls.length, 5);
});

test('AgyAccountsTab compares CLI versions, handles partial results and recovers after offline checks', async t => {
  let response = version();
  const h = await loadStatefulUiBundle(entry, {
    window: {},
    fetch: async () => response,
  });
  t.after(h.resetHooks);
  const status = makeAgySnapshot();
  const render = () => h.render(h.exports.AgyAccountsTab, { status, locale: 'en', onStatusUpdate() {} });
  render();
  await setImmediate();
  assert.match(render().html, /Up to date/);
  for (const [next, label] of [
    [version({ state: 'ahead', current: '1.3.0' }), /Ahead of official release/],
    [version({ state: 'unknown', latest: null }), /Current 1\.2\.3.*Official latest Unknown.*Comparison unavailable/],
    [version({ state: 'unknown', current: null }), /Current Unknown.*Official latest 1\.2\.3.*Comparison unavailable/],
    [version({ state: 'unknown' }), /Comparison unavailable/],
    [Response.json({ error: 'private failure' }, { status: 500 }), /Check failed/],
    [new Response('<html>unexpected</html>'), /Check failed/],
    [version({ state: 'update', latest: '2.0.0' }), /Update available/],
  ] as const) {
    response = next;
    await button(render().controls, 'Check versions').onClick();
    assert.match(render().html, label);
    assert.doesNotMatch(render().html, /Up to date|private failure/);
  }
});

test('AgyAccountsTab checks only the chosen account, preserves stale results and safely explains failures', async t => {
  const requests: unknown[] = [];
  const pending = Promise.withResolvers<Response>();
  let response: Promise<Response> = pending.promise;
  const h = await loadStatefulUiBundle(entry, {
    window: {},
    fetch: async (url: string, init: RequestInit) => {
      if (url === versionsPath) return version();
      requests.push([url, init.method, JSON.parse(String(init.body))]);
      return response;
    },
  });
  t.after(h.resetHooks);
  const preferred = { ...account, id: 'other', label: 'Other', isPreferred: true };
  let status = makeAgySnapshot({ accounts: [preferred, account], models: [{ ...model, value: 'shared-only' }] });
  const render = (locale = 'zh') => h.render(h.exports.AgyAccountsTab, {
    status, locale, onStatusUpdate(next: StatusSnapshot) { status = next; },
  });
  const initial = render();
  assert.match(initial.html, /本地凭据已保存/);
  assert.match(initial.html, /尚未检测/);
  assert.match(initial.html, /企业账号不支持查询额度/);
  assert.doesNotMatch(initial.html, /已在线验证|暂未采样|刷新配额|shared-only/);
  assert.deepEqual(requests, []);
  await setImmediate();
  const check = button(initial.controls, '检测模型', 1).onClick();
  const checking = render();
  assert.equal(button(checking.controls, '检测中…').disabled, true);
  assert.equal(button(checking.controls, '检查版本').disabled, false);
  assert.deepEqual(requests, [[modelsPath, 'POST', { accountId: 'biz' }]]);
  const verified: AccountHealthSnapshot = {
    ...account, authVerification: 'verified',
    modelCatalog: { models: [model], complete: false, checkedAt },
  };
  pending.resolve(Response.json({ ok: true, status: { ...status, accounts: [preferred, verified] } }));
  await check;
  const updated = render();
  assert.match(updated.html, /已在线验证/);
  assert.match(updated.html, /部分列表/);
  assert.match(updated.html, /10:35/);
  assert.match(updated.html, /未测试推理/);
  assert.match(updated.html, /Pro model.*pro-id.*low \/ high/);
  assert.equal(updated.html.match(/pro-id/g)?.length, 1);
  assert.doesNotMatch(updated.html, /shared-only/);

  const failed = {
    ...verified, lastError: 'private details',
    modelCatalog: { ...verified.modelCatalog, failure: { stage: 'session', reason: 'timeout', at: checkedAt + 60_000 } },
  };
  response = Promise.resolve(Response.json({
    error: 'private details', status: { ...status, accounts: [preferred, failed] },
  }, { status: 502 }));
  await button(updated.controls, '检测模型', 1).onClick();
  assert.match(render().html, /10:36.*创建 ACP 会话.*超时.*网络.*上次成功结果.*pro-id/);
  assert.match(render('en').html, /ACP session setup.*Timed out.*stale.*Partial list.*Inference untested/);
  assert.doesNotMatch(render().html, /private details/);

  status = { ...status, accounts: [preferred, verified] };
  response = Promise.resolve(new Response('not a snapshot'));
  await button(render().controls, '检测模型', 1).onClick();
  assert.match(render().html, /检测失败.*上次成功结果.*pro-id/);
  assert.deepEqual(requests, Array(3).fill([modelsPath, 'POST', { accountId: 'biz' }]));
});

test('AgyConfigTab global model refresh requires an affirmative acknowledgement and usable snapshot', async t => {
  const requests: unknown[] = [];
  let response: Response;
  const h = await loadStatefulUiBundle(entry, {
    fetch: async (url: string, init: RequestInit) => {
      requests.push([url, init.method, JSON.parse(String(init.body))]);
      return response;
    },
  });
  t.after(h.resetHooks);
  let status = makeAgySnapshot({ models: [model] });
  const render = () => h.render(h.exports.AgyConfigTab, {
    status, locale: 'en', onDirtyChange() {}, onStatusUpdate(next: StatusSnapshot) { status = next; },
  });
  for (const next of [
    new Response('<html>fallback</html>'),
    Response.json({ ok: false, status }),
    Response.json({ ok: true }),
    Response.json({ ok: true, status: { ...status, models: [] } }),
    Response.json({ error: 'private details', status: { ...status, updatedAt: 5000 } }, { status: 502 }),
  ]) {
    response = next;
    await button(render().controls, 'Refresh models').onClick();
    assert.match(render().html, /Could not refresh the catalog/);
    assert.doesNotMatch(render().html, /Model catalog refreshed|private details/);
  }
  assert.equal(status.updatedAt, 5000);
  response = Response.json({ ok: true, status });
  await button(render().controls, 'Refresh models').onClick();
  assert.match(render().html, /Model catalog refreshed/);
  assert.deepEqual(requests, Array(6).fill([modelsPath, 'POST', {}]));
});

test('AgyAccountsTab discards late checks after closing the panel', async t => {
  const versions = Promise.withResolvers<Response>();
  const models = Promise.withResolvers<Response>();
  let versionCalls = 0;
  let updates = 0;
  const h = await loadStatefulUiBundle(entry, {
    window: {},
    fetch: async (url: string) => {
      if (url === versionsPath) return ++versionCalls === 1 ? versions.promise : version();
      return models.promise;
    },
  });
  t.after(h.resetHooks);
  const status = makeAgySnapshot({ accounts: [account] });
  const render = () => h.render(h.exports.AgyAccountsTab, {
    status, locale: 'en', onStatusUpdate() { updates++; },
  });
  render();
  h.resetHooks();
  const mounted = render();
  await setImmediate();
  assert.equal(versionCalls, 1);
  const checking = button(mounted.controls, 'Check models').onClick();
  h.resetHooks();
  render();
  await setImmediate();
  assert.equal(versionCalls, 2);
  versions.resolve(version({ state: 'ahead', current: '9.0.0' }));
  models.resolve(Response.json({ ok: true, status }));
  await checking;
  await setImmediate();
  assert.equal(updates, 0);
  assert.match(render().html, /Up to date/);
  assert.doesNotMatch(render().html, /9\.0\.0/);
});

test('AgyAccountsTab keeps complete lists compact and does not offer disabled accounts a probe', async t => {
  const h = await loadStatefulUiBundle(entry, { fetch: async () => version() });
  t.after(h.resetHooks);
  const models = Array.from({ length: 4 }, (_, i) => ({ name: `Model ${i}`, value: `id-${i}`, efforts: [] }));
  const status = makeAgySnapshot({
    accounts: [
      { ...account, authVerification: 'verified', modelCatalog: { checkedAt, models, complete: true } },
      { ...account, id: 'disabled', enabled: false, modelCatalog: {
        models: [], complete: false, failure: { stage: 'catalog', reason: 'empty', at: checkedAt },
      } },
    ],
  });
  const panel = h.render(h.exports.AgyAccountsTab, { status, locale: 'en', onStatusUpdate() {} });
  assert.match(panel.html, /Model 0.*id-0.*Model 2.*id-2.*<details>.*1 more model.*Model 3.*id-3.*<\/details>/);
  assert.doesNotMatch(panel.html, /Partial list|Effort|Quota not sampled/);
  assert.match(panel.html, /Model discovery.*No models returned.*project/);
  assert.equal(button(panel.controls, 'Check models', 1).disabled, true);
});
