import assert from 'node:assert/strict';
import { test } from 'node:test';
import { en, zh } from '../src/ui/settings-copy.ts';
import { routingConfigToDraft } from '../src/ui/routing-editor.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { makeOpenCodeEditWorktree } from './fixtures/opencode-ui.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeT } from './native-ui-helpers.ts';

const tZh = makeT('zh');
const tEn = makeT('en');

test('Workbench preview and new tasks use saved OpenCode policy unless explicitly overridden', async t => {
  const calls: Array<{path:string; body:Record<string,unknown>}> = [];
  const id='opencode/fixture-code-free';
  const h=await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const config = createDefaultRoutingConfig();
    config.localAgents = createDefaultLocalAgentsConfig();
    config.localAgents.agents.opencode = {enabled:true};
    export function changedConfig() {
      const changed = JSON.parse(JSON.stringify(config));
      changed.localAgents.agents.codex.autoParticipate = false;
      return changed;
    }
  `, {
    window:{location:new URL('https://fixture.invalid/')},
    FormData: class extends Map<string,string> {
      constructor() { super([['agent','opencode'],['model',id],['category','deep'],['prompt','fixture']]); }
    },
    fetch:async (url:string,init:RequestInit)=>{
      calls.push({path:new URL(url).pathname,body:JSON.parse(String(init.body))});
      return Response.json({ok:true,runId:'next',selection:{agent:'opencode',agentLabel:'OpenCode',model:id,
        writeBoundary:'worktree',approvalPolicy:'auto',explanation:{summary:'fixture',excluded:[]}}});
    },
  });
  t.after(h.resetHooks);
  const {config}=h.exports;
  config.localAgents.writePolicy='worktree';
  const agents=[{id:'opencode',label:'OpenCode',version:'2.5.1',enabled:true,available:true,
    models:[{id,label:'Code',imageInput:false,efforts:[],openCode:{anonymous:true,price:'free',nativeChat:true}}]}];
  const render=(simulator:boolean)=>h.render(h.exports.TaskForm,{
    t:tEn,config,agents,simulator,...(!simulator && {source:{sourceRunId:'prev'},sourceRun:{runId:'prev',sessionId:'owner'}}),
  });
  const choose=(label:string,value:string)=>{
    const picker=h.controls.find(c=>c.tag==='picker' && c.props['aria-label']===label)!;
    assert.ok(picker.props.options.some((o:{value:string;disabled?:boolean})=>o.value===value && !o.disabled));
    picker.props.onChange(value);
  };
  const submit=async()=>h.controls.find(c=>c.tag==='form')!.props.onSubmit({preventDefault(){},currentTarget:{reset(){}}});
  render(true);
  choose(en.localAgentsFactModel,JSON.stringify({channel:'local',agent:'opencode',model:id}));
  assert.ok(render(true).html.includes(en.ocTreeTurn));
  await submit();
  assert.match(calls[0]!.path,/routing\/preview$/);
  assert.equal(calls[0]!.body.writeMode,undefined);
  assert.equal(calls[0]!.body.requiresStrictReadOnly,undefined);
  assert.ok(render(true).html.includes('<p>fixture</p>'));
  const next = h.render(h.exports.TaskForm,{t:tEn,config:h.exports.changedConfig(),agents,simulator:true});
  assert.ok(!next.html.includes('<p>fixture</p>'), 'a previous policy cannot supply the current preview');
  choose(en.localAgentsFactMode,'read-only');
  assert.ok(render(true).html.includes(en.ocReadOnlyTurn));
  await submit();
  assert.equal(calls[1]!.body.writeMode,'read-only');
  h.resetHooks();
  config.localAgents.writePolicy='workspace-write';
  render(false);
  choose(en.octopusExecutor,'opencode');
  render(false);
  choose(en.localAgentsFactModel,JSON.stringify({channel:'local',agent:'opencode',model:id}));
  // The server resolves the saved policy against the owning session preset.
  // Only an explicit override can claim a direct write before submission.
  const implicit = render(false).html;
  assert.match(implicit, /Direct writes are for standard sessions only/);
  assert.ok(!implicit.includes(en.ocDirectTurn));
  choose(en.localAgentsFactMode,'workspace-write');
  assert.ok(render(false).html.includes(en.ocDirectTurn));
  choose(en.localAgentsFactMode,'');
  render(false);
  await submit();
  assert.match(calls[2]!.path,/start$/);
  assert.equal(calls[2]!.body.sessionId,'owner');
  assert.equal(calls[2]!.body.sourceRunId,undefined);
  assert.equal(calls[2]!.body.writeMode,undefined);
  assert.equal(calls[2]!.body.accountId,undefined);
});

const bindingForm = `
  export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
  import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
  import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
  export function config(rule) {
    const localAgents = createDefaultLocalAgentsConfig();
    localAgents.agents.opencode = { enabled:true };
    return { ...createDefaultRoutingConfig(), localAgents, scenarioRoutes:{engineering:JSON.parse(JSON.stringify(rule))} };
  }
`;

test('Workbench keeps a revoked same-model scenario pin distinct from keyless and respects explicit alternatives', async t => {
  const h = await loadStatefulUiBundle(bindingForm);
  t.after(h.resetHooks);
  const agent = 'opencode', model = 'opencode/free', other = 'opencode/other';
  const stale = 'oc-' + '1'.repeat(32), valid = 'oc-' + '2'.repeat(32);
  const endpoint = { channel: 'local', agent, model };
  const pinned = { ...endpoint, accountId: stale };
  const alternate = { ...endpoint, accountId: valid };
  const agents = [{ id:agent, label:'OpenCode', enabled:true, available:true, version:'2.5.1',
    models:[model, other].map(id => ({ id, label:id, efforts:[], openCode:{ anonymous:true, price:'free' } })),
    accounts:[{accountId:valid, label:'Backup', explicitOnly:true, modelsComplete:true, models:[model]}] },
    ...['codex','agy'].map(id => ({id, label:id, enabled:true, available:true, models:[],
      accounts:[{accountId:id, label:'Local', signedIn:true}]}))];
  const render = (rule: object, translate = tEn, simulator = true) => h.render(h.exports.TaskForm, {
    agents, t:translate, simulator, config:h.exports.config(rule),
  }).html;
  const picker = (label: string) => h.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === label)!.props;
  const disabled = () => h.controls.find(c => c.props.className === 'oct-primary')!.props.disabled;
  const only = { primary:pinned };
  const config = h.exports.config(only);
  assert.doesNotMatch(h.render(h.exports.TaskForm, { t:tEn, config, simulator:true, agents:[], accountsReady:false }).html,
    /Clear or repair|Default without a key/);
  assert.match(render(only, tZh, false), /场景路由.*解除或修复/);
  assert.ok(disabled());
  render(only);
  picker(en.localAgentsFactModel).onChange(JSON.stringify(endpoint));
  const blocked = render(only);
  assert.match(blocked, /Clear or repair it in Scenario routing/);
  assert.ok(!blocked.includes(stale) && !blocked.includes(en.routeKeylessDefault));
  assert.equal(picker(en.routeLegacyBinding).options[0].label, en.routeStaleBinding);
  assert.ok(disabled());
  await h.controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault(){} });
  const noBindings = [{...agents[0], accounts:[]}];
  const removed = h.render(h.exports.TaskForm, { t:tEn, config, simulator:true, agents:noBindings }).html;
  assert.match(removed, /Clear or repair it in Scenario routing/);
  assert.ok(!removed.includes(en.routeKeylessDefault) && disabled());
  const clean = h.render(h.exports.TaskForm, { t:tEn, config:h.exports.config({primary:endpoint}), simulator:true, agents:noBindings });
  assert.ok(!disabled() && !clean.controls.some(c => c.props['aria-label'] === en.routeLegacyBinding));
  for (const rule of [{primary:pinned, fallback:alternate}, {primary:alternate, fallback:pinned}]) {
    assert.match(render(rule), /Use scenario bindings.*Backup/);
    assert.ok(!disabled());
  }
  assert.ok(render({primary:pinned, fallback:endpoint}).includes(en.routeKeylessDefault));
  assert.ok(!disabled());
  assert.ok(render({primary:endpoint}).includes(en.routeKeylessDefault));
  render(only);
  picker(en.routeLegacyBinding).onChange(JSON.stringify([agent,valid]));
  assert.doesNotMatch(render(only), /Clear or repair/);
  assert.ok(!disabled());
  picker(en.routeLegacyBinding).onChange('');
  render(only);
  assert.ok(disabled());
  picker(en.localAgentsFactModel).onChange(JSON.stringify({...endpoint, model:other}));
  assert.doesNotMatch(render(only), /Clear or repair/);
  assert.ok(!disabled());
  for (const id of ['codex','agy']) {
    picker(en.octopusExecutor).onChange(id);
    assert.doesNotMatch(render(only), /Clear or repair/);
    assert.equal(picker(en.octopusAccount).options[0].label, en.octopusAuto);
    assert.ok(!disabled());
  }
});

test('Zen deadlines refresh memoized choices and invalidate only the expired binding’s preview, including late replies', async t => {
  let now = 100_000;
  const timers = new Map<() => void, number>();
  const advance = (ms: number) => {
    assert.deepEqual([...timers.values()], [ms]);
    const fire = [...timers.keys()][0]!;
    timers.delete(fire);
    now += ms;
    fire();
  };
  const agent = 'opencode', model = 'opencode/paid', earlier = 'opencode/earlier';
  const accountId = 'oc-' + '1'.repeat(32), backup = 'oc-' + '2'.repeat(32);
  const primary = { channel:'local', agent, model, accountId };
  const agents = [{ id:agent, label:'OpenCode', enabled:true, available:true, version:'2.5.1',
    models:[model, earlier].map(id => ({id, label:id, efforts:[], openCode:{anonymous:false,price:'paid',origin:'zen'}})),
    accounts:[
      {accountId, label:'First', explicitOnly:true, modelsComplete:true, models:[model,earlier],
        zenPaidUntil:{[model]:now+300, [earlier]:now+100}},
      {accountId:backup, label:'Backup', explicitOnly:true, modelsComplete:true, models:[model],
        zenPaidUntil:{[model]:now+600}},
    ] }];
  const late = Promise.withResolvers<Response>();
  const response = () => Response.json({ok:true, selection:{agent,agentLabel:'OpenCode',model,accountId,
    writeBoundary:'read-only',approvalPolicy:'auto',explanation:{summary:'paid preview',excluded:[]}}});
  const fetch = t.mock.fn(async () => response());
  const h = await loadStatefulUiBundle(bindingForm, {
    window:{location:new URL('https://fixture.invalid/')}, fetch,
    Date:class extends Date { static now(){ return now; } },
    setTimeout(fn:()=>void, ms:number) { timers.set(fn, ms); return fn; },
    clearTimeout(fn:()=>void) { timers.delete(fn); },
    setInterval:assert.fail,
    FormData:class extends Map<string,string> {
      constructor(){ super([['agent',agent],['model',model],['category','deep']]); }
    },
  });
  t.after(h.resetHooks);
  const config = h.exports.config({primary});
  const render = () => h.render(h.exports.TaskForm, { t:tEn, config, agents, simulator:true }).html;
  const models = () => h.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.localAgentsFactModel)!.props;
  const offered = (id:string) => models().options.some((o:{value:string}) => o.value && JSON.parse(o.value).model === id);
  const submit = () => h.controls.find(c => c.tag === 'form')!.props.onSubmit({preventDefault(){}, currentTarget:{}});
  render();
  models().onChange(JSON.stringify({channel:'local',agent,model}));
  render();
  assert.ok(offered(earlier) && offered(model));
  await submit();
  assert.match(render(), /paid preview/);
  advance(100);
  assert.match(render(), /paid preview/);
  assert.ok(!offered(earlier) && offered(model));
  advance(200);
  assert.doesNotMatch(render(), /paid preview/);
  assert.ok(offered(model), 'the backup still has a live grant');
  assert.equal(h.controls.find(c => c.props.className === 'oct-primary')!.props.disabled, true);
  advance(300);
  assert.doesNotMatch(render(), /paid preview/);
  assert.ok(!offered(model));
  assert.equal(timers.size, 0);
  assert.equal(fetch.mock.callCount(), 1);
  h.resetHooks();
  now = 100_000;
  fetch.mock.mockImplementation(() => late.promise);
  render();
  const pending = submit();
  advance(100);
  render();
  advance(200);
  late.resolve(response());
  await pending;
  assert.doesNotMatch(render(), /paid preview/);
  h.resetHooks();
  assert.equal(timers.size, 0);
  assert.equal(fetch.mock.callCount(), 2);
});

test('opencode-login-client enforces origin checks, sanitizes responses, prevents races, clears stale selections on failure, and protects existing routes', async t => {
  const location = { origin: 'https://settings.test' };
  const document = { baseURI: 'https://settings.test/' };
  const calls: Array<{ url: string; body: Record<string, unknown>; signal?: AbortSignal | null }> = [];
  const pending = Promise.withResolvers<Response>();
  let mode: 'ok' | 'pending' | 'forged' | 'fail' | 'service' | 'data' = 'ok';
  const h = await loadStatefulUiBundle(`
    export {
      createNativeLoginStore,
      mergeOpenCodeLoginStatus,
      postNativeLogin,
      publicNativeLoginStatus,
    } from './src/ui/opencode-login-client.ts';
    export { AccountRequestError } from './src/ui/account-client.ts';
  `, {
    AbortSignal,
    location,
    document,
    fetch: async (url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ url: url.href, body, signal: init.signal ?? null });
      if (mode === 'pending') return pending.promise;
      if (mode === 'fail') return Response.json({ error: 'private-detail' }, { status: 502 });
      if (mode === 'service' || mode === 'data') return Response.json({
        error: mode === 'service' ? 'opencode_service' : 'opencode_data_directory', reason: 'timeout', message: '/private'
      }, { status: 409 });
      if (mode === 'forged') {
        return Response.json({
          enabled: true,
          providers: ['google'],
          models: ['evil/spoofed-model'],
          secret: 'should-drop',
        });
      }
      return Response.json({
        enabled: true,
        providers: ['google-ai-plan', 'anthropic'],
        models: ['google-ai-plan/gemini-4-neon', 'anthropic/claude-sonnet'],
        secret: 'private-token',
      });
    },
  });
  t.after(h.resetHooks);
  const { createNativeLoginStore, mergeOpenCodeLoginStatus, postNativeLogin, publicNativeLoginStatus } = h.exports;

  // Client boundary sanitization
  assert.deepEqual(
    structuredClone(publicNativeLoginStatus({ enabled: true, providers: ['google'], models: ['google/a'], secret: 'x' })),
    { enabled: true, providers: ['google'], models: ['google/a'] },
  );
  assert.throws(() => publicNativeLoginStatus({ enabled: true, providers: ['opencode'], models: ['opencode/a'] }));
  assert.throws(() => publicNativeLoginStatus({ enabled: true, providers: ['google', 'google'], models: [] }));
  assert.throws(() => publicNativeLoginStatus({ enabled: true, providers: ['google'], models: ['other/a'] }));
  assert.throws(() => publicNativeLoginStatus({ enabled: false, providers: ['google'], models: [] }));

  // Outgoing request validation and same-origin checks
  const signal = new AbortController().signal;
  for (const action of ['enable', 'revoke']) await assert.rejects(postNativeLogin({ action }, signal));
  for (const base of ['https://other.test/', 'https://user:pass@settings.test/', 'http://settings.test/', 'file:///settings/']) {
    document.baseURI = base;
    await assert.rejects(postNativeLogin({ action: 'status' }, signal), { status: 403 });
  }
  assert.equal(calls.length, 0);
  location.origin = 'http://192.168.31.130:3080';
  document.baseURI = location.origin + '/host/';

  // Race protection & clearing stale state on failure
  const store = createNativeLoginStore(postNativeLogin);
  mode = 'pending';
  const staleStatus = store.loadStatus();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, location.origin + '/host/api/octopus/opencode/native-login');
  mode = 'ok';
  assert.equal(await store.refresh(), true);
  assert.equal(calls[0]!.signal?.aborted, true);
  pending.resolve(Response.json({ enabled: false, providers: [], models: [] }));
  await staleStatus;
  assert.equal(store.snapshot().status?.enabled, true);
  assert.deepEqual(Array.from(store.snapshot().status.providers), ['google-ai-plan', 'anthropic']);

  mode = 'fail';
  const refreshed = await store.refresh();
  assert.equal(refreshed, false);
  assert.equal(store.snapshot().status, undefined);
  assert.equal(store.snapshot().error, 'failed');

  mode = 'service';
  assert.equal(await store.refresh(), false);
  assert.equal(store.snapshot().error, 'opencode_service');
  assert.equal(store.snapshot().reason, 'timeout');
  mode = 'data';
  assert.equal(await store.refresh(), false);
  assert.equal(store.snapshot().error, 'opencode_data_directory');
  assert.equal(store.snapshot().reason, undefined);
  assert.doesNotMatch(JSON.stringify(store.snapshot()), /private/);
  mode = 'forged';
  await assert.rejects(postNativeLogin({ action: 'status' }, signal), { status: 502 });

  // Merge guards: trusted & ready v2.5.1 only, never overwrite existing legacy/zen models
  const baseOpenCode = {
    id: 'opencode',
    label: 'OpenCode',
    enabled: true,
    available: true,
    version: '2.5.1',
    probedAt: 1,
    models: [
      { id: 'opencode/big-pickle', label: 'Big Pickle', efforts: [], openCode: { anonymous: true, price: 'free' } },
      { id: 'google-ai-plan/gemini-4-neon', label: 'Legacy local', efforts: [], openCode: { origin: 'local', anonymous: false, price: 'unknown' } },
    ],
  };
  const merged = mergeOpenCodeLoginStatus([baseOpenCode], {
    enabled: true,
    providers: ['google-ai-plan', 'anthropic'],
    models: ['google-ai-plan/gemini-4-neon', 'anthropic/claude-sonnet'],
  }, { savedEnabled: true, baseURI: document.baseURI, origin: location.origin })!;
  assert.equal(merged[0]!.models.length, 3);
  assert.equal(merged[0]!.models[1]!.openCode.origin, 'local');
  assert.deepEqual(structuredClone(merged[0]!.models[2]), {
    id: 'anthropic/claude-sonnet',
    label: 'anthropic/claude-sonnet',
    efforts: [],
    imageInput: false,
    isDefault: false,
    openCode: { origin: 'native', anonymous: false, price: 'unknown' },
  });
  assert.equal(
    mergeOpenCodeLoginStatus([{ ...baseOpenCode, code: 'opencode_handshake' }], {
      enabled: true, providers: ['anthropic'], models: ['anthropic/claude-sonnet'],
    }, { savedEnabled: true, baseURI: document.baseURI, origin: location.origin })![0]!.models.length,
    2,
  );
  assert.equal(
    mergeOpenCodeLoginStatus([baseOpenCode], {
      enabled: true, providers: ['anthropic'], models: ['anthropic/claude-sonnet'],
    }, { savedEnabled: true, baseURI: 'http://192.168.1.2/', origin: location.origin })![0]!.models.length,
    2,
  );
});

test('scenario page discovers signed-in providers without opening the panel or having a keyless model', async t => {
  const location = new URL('https://settings.test/');
  const calls: string[] = [];
  let models = ['google-ai-plan/gemini-4-neon', 'anthropic/claude-sonnet'];
  const h = await loadStatefulUiBundle(`
    export { ScenarioRoutes } from './src/ui/ScenarioRoutes.tsx';
    export { nativeLoginStore } from './src/ui/opencode-login-client.ts';
  `, {
    AbortSignal, location, document: { baseURI: location.href },
    fetch: async (url: URL, init: RequestInit) => {
      if (String(url).includes('benchmarks')) return Response.json({}, { status: 404 });
      assert.match(String(url), /opencode\/native-login$/);
      calls.push(JSON.parse(String(init.body)).action);
      return Response.json({ enabled: true, providers: ['google-ai-plan', 'anthropic'], models });
    },
  });
  t.after(h.resetHooks);
  const agents = [{ id: 'opencode', label: 'OpenCode', version: '2.5.1', enabled: true, code: 'opencode_model',
    command: 'fixture', available: false, probedAt: 1, models: [], declared: { loadSession: true } }];
  const snapshot = { agents, busy: false };
  const status = { subscribe() {}, snapshot: () => snapshot, load: async () => {} };
  const localAgents = { agents: { opencode: { enabled: true, autoParticipate: true } },
    writePolicy: 'read-only', exceptions: [] };
  const render = () => h.render(h.exports.ScenarioRoutes, {
    t: tEn, status, savedAgents: localAgents, draft: { ...routingConfigToDraft(createDefaultRoutingConfig()), localAgents }, grants: [], editor: {}, disabled: false,
  });
  const choices = () => render().controls.find(c => c.tag === 'picker' &&
    c.props['aria-label'] === 'Code review · Primary')!.props.options.map((o: any) => o.label).join(' ');
  await t.waitFor(() => assert.match(choices(), /google-ai-plan.*anthropic/));
  assert.deepEqual(calls, ['status']);
  assert.match(render().html, /subscription.*charges/);
  assert.doesNotMatch(render().html, /No eligible signed-in/);
  models = [];
  await h.exports.nativeLoginStore().refresh();
  assert.doesNotMatch(choices(), /google-ai-plan|anthropic/);
  assert.match(render().html, /No eligible signed-in/);
  assert.deepEqual(calls, ['status', 'refresh']);
});

test('a new signed-in Workbench task uses the live root owner without importing the selected run', async t => {
  const id = 'plan/chat';
  const sent: Record<string, unknown>[] = [];
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const config = createDefaultRoutingConfig();
    config.localAgents = createDefaultLocalAgentsConfig();
    config.localAgents.writePolicy = 'worktree';
    config.localAgents.agents.opencode = { enabled: true };
  `, {
    window: { location: new URL('https://fixture.invalid/') },
    FormData: class extends Map<string, string> {
      constructor() { super([['agent','opencode'],['model',id],['category','code-review'],['prompt','fixture']]); }
    },
    fetch: async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, runId: 'next' });
    },
  });
  t.after(h.resetHooks);
  const { config } = h.exports;
  const agents = [{ id: 'opencode', label: 'OpenCode', version: '2.5.1', enabled: true, available: true,
    models: [{ id, label: id, efforts: [], openCode: { origin: 'native', anonymous: false, price: 'unknown' } }] }];
  const render = () => h.render(h.exports.TaskForm, { t: tEn, config, agents, source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' } });
  const choose = (label: string, value: string) => render().controls.find(c =>
    c.tag === 'picker' && c.props['aria-label'] === label)!.props.onChange(value);
  choose(en.octopusExecutor, 'opencode');
  choose(en.localAgentsFactModel, JSON.stringify({ channel: 'local', agent: 'opencode', model: id }));
  await render().controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault() {}, currentTarget: { reset() {} } });
  assert.deepEqual(sent, [{ agent: 'opencode', model: id, category: 'code-review', writeMode: 'read-only',
    sessionId: 'owner', prompt: 'fixture' }]);
});

test('downstream UI surfaces label native login distinctly and block accountId, effort, writes, images, and resume', async t => {
  const location = new URL('https://settings.test/');
  const nativeId = 'google-ai-plan/gemini-4-neon';
  const legacyId = 'studio/alpha';
  const legacyAccountId = 'oc-' + '6'.repeat(32);
  const freeId = 'opencode/big-pickle';
  const nativeRow = {
    id: nativeId,
    label: nativeId,
    efforts: [],
    imageInput: false,
    isDefault: false,
    openCode: { origin: 'native' as const, anonymous: false, price: 'unknown' as const },
  };
  const status = {
    id: 'opencode',
    label: 'OpenCode',
    enabled: true,
    available: true,
    version: '2.5.1',
    command: '/fixture/opencode',
    probedAt: Date.now(),
    accounts: [{ accountId: legacyAccountId, label: 'Studio', origin: 'local' as const, explicitOnly: true as const, modelsComplete: true, models: [legacyId] }],
    models: [
      { id: freeId, label: 'Big Pickle', efforts: [], openCode: { anonymous: true, price: 'free' as const } },
      { id: legacyId, label: legacyId, efforts: [], openCode: { anonymous: false, price: 'unknown' as const, origin: 'local' as const } },
      nativeRow,
    ],
  };
  const config = createDefaultRoutingConfig();
  config.localAgents = {
    writePolicy: 'worktree',
    timeoutSeconds: 600,
    agents: { codex: { enabled: true }, agy: { enabled: true }, opencode: { enabled: true } },
    exceptions: [],
  };
  const h = await loadStatefulUiBundle(`
    export { ControlledModels } from './src/ui/OpenCodeProviders.tsx';
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    export { LocalAgentStatusToolView } from './src/ui/LocalAgentToolViews.tsx';
    export { openCodeModelDetail, openCodeWriteHint } from './src/ui/route-models.ts';
    export { namedOptions } from './src/ui/account-options.ts';
    export const formConfig = JSON.parse(${JSON.stringify(JSON.stringify(config))});
  `, {
    AbortSignal,
    location,
    document: { baseURI: location.href },
    fetch: async () => Response.json({ enabled: false, providers: [], models: [] }),
  });
  t.after(h.resetHooks);

  const controlledZh = h.render(h.exports.ControlledModels, { status, t: tZh }).html.replace(/<\/?bdi>/g, '');
  assert.match(controlledZh, /google-ai-plan\/gemini-4-neon · 原生登录 · 可能使用订阅或计费 · 只读/);
  assert.match(controlledZh, /studio\/alpha · 旧绑定 · 价格未知 · 只读/);
  assert.doesNotMatch(controlledZh, /google-ai-plan\/gemini-4-neon.*需要旧绑定/);
  assert.equal(h.exports.namedOptions(status, false, nativeId).length, 0);
  assert.match(h.exports.openCodeWriteHint(config.localAgents, 'worktree', tEn, status, nativeRow, false), /Native sign-in is read-only/);

  // Tool view preserves native origin label
  const toolHtml = h.render(h.exports.LocalAgentStatusToolView, {
    t: tZh,
    phase: 'result',
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
    block: {
      content: [{ type: 'text', text: JSON.stringify({ writePolicy: 'read-only', agents: [{ id: 'opencode', label: 'OpenCode', enabled: true, available: true, models: [nativeRow] }] }) }],
    },
  }).html;
  assert.match(toolHtml, /原生登录 · 可能使用订阅或计费 · 只读/);

  // TaskForm enforces read-only, no accountId, no effort, no images, no resume for native login
  const renderTask = () => h.render(h.exports.TaskForm, {
    simulator: true,
    config: h.exports.formConfig,
    agents: [status],
    accountsReady: true,
    t: tEn,
  });
  const modelPicker = () => renderTask().controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.localAgentsFactModel)!.props;
  const nativeOpt = modelPicker().options.find((o: { label: string }) => o.label.includes(nativeId));
  assert.ok(nativeOpt?.detail?.includes(en.routeNativeLogin));
  modelPicker().onChange(nativeOpt.value);

  const after = renderTask();
  assert.doesNotMatch(after.html, /Select a compatible legacy binding|Legacy binding required/);
  const writePicker = after.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.localAgentsFactMode)!.props;
  assert.equal(writePicker.options.find((o: { value: string }) => o.value === 'worktree').disabled, true);
  assert.equal(writePicker.options.find((o: { value: string }) => o.value === 'workspace-write').disabled, true);
  assert.equal(writePicker.options.find((o: { value: string }) => o.value === 'read-only').disabled, false);
  const resumeInput = after.controls.find(c => c.tag === 'input' && c.props.name === 'resume')!.props;
  assert.equal(resumeInput.disabled, true);
});

test('cold-start Workbench TaskForm sends sessionId instead of sourceRunId for native/auto OpenCode while preserving isolation and other executors', async t => {
  const sent: Record<string, unknown>[] = [];
  let fields: Array<[string, string]> = [['category', 'code-review'], ['prompt', 'inspect']];
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export function makeConfig(opts = {}) {
      const config = createDefaultRoutingConfig();
      config.localAgents = createDefaultLocalAgentsConfig();
      config.localAgents.writePolicy = opts.writePolicy ?? 'read-only';
      config.localAgents.agents.opencode = { enabled: true, ...(opts.auto ? { autoParticipate: true } : {}) };
      if (opts.rule) config.scenarioRoutes = { 'code-review': JSON.parse(JSON.stringify(opts.rule)) };
      return config;
    }
  `, {
    window: { location: new URL('https://fixture.invalid/') },
    FormData: class extends Map<string, string> {
      constructor() { super(fields); }
    },
    fetch: async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, runId: 'next' });
    },
  });
  t.after(h.resetHooks);
  const nativePrimary = { channel: 'local', agent: 'opencode', model: 'plan/chat' };
  const submit = async (props: Record<string, unknown>) => {
    h.resetHooks();
    const out = h.render(h.exports.TaskForm, { t: tEn, ...props });
    await out.controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault() {}, currentTarget: { reset() {} } });
    return sent.at(-1)!;
  };

  // 1. Cold start (agents empty) with saved native scenario primary -> sends sessionId, NOT sourceRunId.
  const coldScenario = await submit({
    config: h.exports.makeConfig({ rule: { primary: nativePrimary } }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(coldScenario.sessionId, 'owner');
  assert.equal(coldScenario.sourceRunId, undefined);

  // 2. Cold start (agents empty) with autoParticipate=true and no rule -> sends sessionId, NOT sourceRunId.
  const coldAuto = await submit({
    config: h.exports.makeConfig({ auto: true }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(coldAuto.sessionId, 'owner');
  assert.equal(coldAuto.sourceRunId, undefined);

  // 3. Other executor (Codex) preserves original sourceRunId behavior even when autoParticipate is on.
  fields = [['agent', 'codex'], ['category', 'code-review'], ['prompt', 'inspect']];
  const codexTask = await submit({
    config: h.exports.makeConfig({ auto: true }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(codexTask.sourceRunId, 'prev');
  assert.equal(codexTask.sessionId, undefined);

  // 4. OpenCode edit worktree isolation is preserved (keeps sourceRunId so backend refuses editOnly).
  fields = [['category', 'code-review'], ['prompt', 'inspect']];
  const editWorktreeTask = await submit({
    config: h.exports.makeConfig({ rule: { primary: nativePrimary } }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner', worktree: makeOpenCodeEditWorktree() },
  });
  assert.equal(editWorktreeTask.sourceRunId, 'prev');
  assert.equal(editWorktreeTask.sessionId, undefined);

  // 5. Mismatched source.sessionId preserves owner check (does not replace with sourceRun.sessionId).
  const mismatchTask = await submit({
    config: h.exports.makeConfig({ rule: { primary: nativePrimary } }),
    agents: [],
    source: { sourceRunId: 'prev', sessionId: 'other-owner' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(mismatchTask.sourceRunId, 'prev');
  assert.equal(mismatchTask.sessionId, 'other-owner');
});

test('Workbench OpenCode auto-model binding default warns of possible subscription/charges when native login may apply and keeps keyless when confirmed', async t => {
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export function makeConfig(opts = {}) {
      const config = createDefaultRoutingConfig();
      config.localAgents = createDefaultLocalAgentsConfig();
      config.localAgents.writePolicy = opts.writePolicy ?? 'read-only';
      config.localAgents.agents.opencode = { enabled: true, ...(opts.auto ? { autoParticipate: true } : {}) };
      if (opts.rule) config.scenarioRoutes = { engineering: JSON.parse(JSON.stringify(opts.rule)) };
      return config;
    }
  `);
  t.after(h.resetHooks);
  const valid = 'oc-' + '9'.repeat(32);
  const zenFree = 'opencode/big-pickle';
  const nativeId = 'plan/chat';
  const agents = [{
    id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1',
    models: [
      { id: zenFree, label: 'Big Pickle', efforts: [], openCode: { origin: 'zen', anonymous: true, price: 'free' } },
      { id: nativeId, label: nativeId, efforts: [], openCode: { origin: 'native', anonymous: false, price: 'unknown' } },
    ],
    accounts: [{ accountId: valid, label: 'Backup', explicitOnly: true, modelsComplete: true, models: [zenFree] }],
  }];
  const bindingDefault = (opts: Record<string, unknown>, translate = tZh, agentsOverride = agents) => {
    h.resetHooks();
    const render = () => h.render(h.exports.TaskForm, {
      t: translate, config: h.exports.makeConfig(opts), agents: agentsOverride, simulator: true,
    });
    render().controls.find(c => c.tag === 'picker' && c.props['aria-label'] === translate('octopusExecutor'))!.props.onChange('opencode');
    const after = render();
    return after.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === translate('routeLegacyBinding'))!.props.options[0].label as string;
  };

  // Native primary or fallback in scenario -> auto + possible subscription/charges (not "默认免密").
  for (const rule of [
    { primary: { channel: 'local', agent: 'opencode', model: nativeId } },
    { primary: { channel: 'local', agent: 'opencode', model: zenFree }, fallback: { channel: 'local', agent: 'opencode', model: nativeId } },
  ]) {
    const labelZh = bindingDefault({ rule }, tZh);
    assert.ok(!labelZh.includes(zh.routeKeylessDefault), labelZh);
    assert.ok(labelZh.includes(zh.octopusAuto) && labelZh.includes(zh.routeNativeCost), labelZh);
    const labelEn = bindingDefault({ rule }, tEn);
    assert.ok(!labelEn.includes(en.routeKeylessDefault), labelEn);
    assert.ok(labelEn.includes(en.octopusAuto) && labelEn.includes(en.routeNativeCost), labelEn);
  }

  // Automatic participation enabled (read-only, no OpenCode scenario endpoints) -> auto + possible subscription/charges.
  const autoZh = bindingDefault({ auto: true }, tZh);
  assert.ok(!autoZh.includes(zh.routeKeylessDefault) && autoZh.includes(zh.routeNativeCost), autoZh);

  // Confirmed keyless-only cases -> still show "默认免密" / "Default without a key".
  assert.equal(bindingDefault({ auto: false }, tZh), zh.routeKeylessDefault);
  assert.equal(bindingDefault({ auto: true, writePolicy: 'worktree' }, tZh), zh.routeKeylessDefault);
  assert.equal(bindingDefault({ auto: true, rule: { primary: { channel: 'local', agent: 'opencode', model: zenFree } } }, tZh), zh.routeKeylessDefault);
});

test('Workbench simulator TaskForm prompts for an owning session on 409 and retries preview with sessionId', async t => {
  const calls: Record<string, unknown>[] = [];
  const nativeId = 'plan/chat';
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const config = createDefaultRoutingConfig();
    config.localAgents = createDefaultLocalAgentsConfig();
    config.localAgents.agents.opencode = { enabled: true };
    config.scenarioRoutes = { engineering: { primary: { channel: 'local', agent: 'opencode', model: 'plan/chat' } } };
  `, {
    window: { location: new URL('https://fixture.invalid/') },
    FormData: class extends Map<string, string> {
      constructor() { super([['category', 'deep']]); }
    },
    fetch: async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push(body);
      if (!body.sessionId) {
        return Response.json({ ok: false, error: 'Select the owning session', sessionIds: ['sess-a', 'sess-b'] }, { status: 409 });
      }
      return Response.json({
        ok: true,
        selection: {
          agent: 'opencode', agentLabel: 'OpenCode', model: nativeId, nativeLogin: 'explicit',
          writeBoundary: 'read-only', approvalPolicy: 'auto',
          explanation: { summary: 'scenario-primary: OpenCode · ' + nativeId, excluded: [] },
        },
      });
    },
  });
  t.after(h.resetHooks);
  const agents = [{
    id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1',
    models: [{ id: nativeId, label: nativeId, efforts: [], openCode: { origin: 'native', anonymous: false, price: 'unknown' } }],
  }];
  const sessionsById = {
    'sess-a': { title: 'Workspace A', cwd: '/repo-a' },
    'sess-b': { title: 'Workspace B', cwd: '/repo-b' },
  };
  const render = () => h.render(h.exports.TaskForm, {
    simulator: true, config: h.exports.config, agents, sessionsById, t: tEn,
  });
  const submit = async () => render().controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault() {}, currentTarget: {} });

  await submit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.sessionId, undefined);
  const prompted = render();
  const ownerPicker = prompted.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.octopusChooseSession);
  assert.ok(ownerPicker, 'simulator must render the owning session picker after 409');
  assert.deepEqual(ownerPicker.props.options.map((o: any) => o.label), ['Workspace A', 'Workspace B']);

  // Submitting before choosing a session stays blocked client-side.
  await submit();
  assert.equal(calls.length, 1);

  ownerPicker.props.onChange('sess-b');
  await submit();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.sessionId, 'sess-b');
  const previewed = render().html;
  assert.match(previewed, /plan\/chat/);
  assert.ok(previewed.includes(en.routeNativeLogin));
});
