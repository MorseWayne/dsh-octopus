import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import { createNativeUiLoader, makeT } from './native-ui-helpers.ts';
import { createStatusView } from '../src/ui/local-agent-status.ts';
import type { OctopusSelectProps } from '../src/ui/OctopusSelect.tsx';
import {
  BUILTIN_AGENT_MANIFESTS, LocalCandidatesUnavailable, confirmedUnavailable, availableModelEfforts, createDefaultLocalAgentsConfig,
  localDiscoveryKey, parseLocalAgentsConfig, recommendScenarioRoutes, scenarioPreviews, selectLocalAgentTarget,
  type LocalAgentModelEntry, type LocalAgentSelectionRequest, type LocalAgentStatus,
} from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { LocalAgentDiscovery, localAgentStatusRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { namedOptions } from '../src/ui/account-options.ts';
import { invalidOpenCodeChange, localModelOptions, suggestedHandoffTarget } from '../src/ui/route-models.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
import { RoutingEditor, type RoutingFormSnapshot } from '../src/ui/routing-editor.ts';

const request = { category:'deep', scenario:{workload:'general', depth:'routine', image:false, focus:'none', minContextTokens:0} } as const;
const model = (id: string, anonymous: boolean, price: 'free' | 'paid' | 'unknown'): LocalAgentModelEntry =>
  ({ id, label: 'Same name', efforts: [], openCode:{anonymous,price} });
const free = model('opencode/alpha', true, 'free');
const paid = model('opencode/alpha-pro', false, 'paid');
paid.openCode!.origin = 'zen';
const local = model(`${'p'.repeat(48)}/${'a'.repeat(70)}/org/${'b'.repeat(53)}`, false, 'unknown');
local.openCode!.origin = 'local';
const localId = 'oc-' + '3'.repeat(32);
const unknown = model('opencode/unknown-free', true, 'unknown');
const keyed = model('opencode/keyed', false, 'free');
// A known historical ID is not proof that the current model is free.
const witness = model('opencode/big-pickle', true, 'paid');
const accountId = 'oc-' + '1'.repeat(32);
const personal = 'oc-' + '2'.repeat(32);
const endpoint = {channel:'local', agent:'opencode',model:paid.id,accountId} as const;
function status(): LocalAgentStatus {
  return { id: 'opencode', label:'OpenCode', enabled:true, available:true, version:'2.5.1', command:process.execPath,
    probedAt:Date.now(), manifest:BUILTIN_AGENT_MANIFESTS.opencode, models:[witness, paid, unknown, keyed, free, local],
    accounts:[{accountId, explicitOnly:true, models:[paid.id,keyed.id], modelsComplete:true, zenPaidUntil:{[paid.id]: Date.now()+60_000}},
      {accountId:localId, origin:'local', explicitOnly:true, modelsComplete:true, models:[local.id]},
      {accountId:personal, explicitOnly:true, models:[free.id], modelsComplete:true}] };
}
function settings(autoParticipate?: boolean) {
  const config = createDefaultLocalAgentsConfig();
  config.agents.opencode = { enabled:true, command:process.execPath, ...(autoParticipate !== undefined && {autoParticipate}) };
  return config;
}

test('OpenCode model length and syntax survive scenario and exception parsing', () => {
  const localRef = (length: number) => {
    const head = Math.min(96, length - 51);
    return `${'p'.repeat(48)}/${'a'.repeat(head)}/${'b'.repeat(length - 50 - head)}`;
  };
  const valid = [128, 129, 137].map(length => 'opencode/' + 'm'.repeat(length - 9));
  valid.push(...[128, 129, 177].map(localRef), 'studio/' + 'a'.repeat(96) + '/org/model:variant');
  const route = (primary: object) => parseRoutingConfig({ version: 3, scenarioRoutes: { engineering: { primary } } });
  for (const id of valid) {
    const primary = { ...endpoint, model: id };
    assert.deepEqual(route(primary).scenarioRoutes?.engineering?.primary, primary);
    const exception = { agent: 'opencode', scope: '*', model: id };
    assert.deepEqual(parseLocalAgentsConfig({ exceptions: [exception] }).exceptions, [exception]);
  }
  for (const id of [localRef(178), 'opencode/' + 'm'.repeat(129), 'opencode/sk-synthetic', 'opencode/model\n',
    'studio/../model', 'studio/constructor', 'studio/a/b/c/d', 'studio/mo*del', 'studio/sk_synthetic', 'studio/a\u202eb']) {
    assert.throws(() => route({ ...endpoint, model: id }), /\.model/);
    assert.throws(() => parseLocalAgentsConfig({ exceptions: [{ agent: 'opencode', scope: '*', model: id }] }), /\.model/);
  }
  for (const target of [{ channel: 'local', agent: 'codex' }, { channel: 'local', agent: 'agy' }, { channel: 'dsh', provider: 'host' }]) {
    assert.ok(route({ ...target, model: 'm'.repeat(128) }).scenarioRoutes?.engineering);
    assert.throws(() => route({ ...target, model: 'm'.repeat(129) }), /128/);
    if ('agent' in target) {
      const exception = { agent: target.agent, scope: '*', model: 'm'.repeat(128) };
      assert.deepEqual(parseLocalAgentsConfig({ exceptions: [exception] }).exceptions, [exception]);
      assert.throws(() => parseLocalAgentsConfig({ exceptions: [{ ...exception, model: 'm'.repeat(129) }] }), /128/);
    }
  }
});

test('OpenCode opt-in round trips separately from enablement and the discovery cache', () => {
  const old = settings();
  const enabled = settings(true);
  assert.deepEqual(parseLocalAgentsConfig(old), old);
  assert.deepEqual(parseLocalAgentsConfig(enabled), enabled);
  const fingerprint = (localAgents: typeof old) => routingConfigFingerprint({...createDefaultRoutingConfig(),localAgents});
  assert.notEqual(fingerprint(old),fingerprint(enabled));
  assert.equal(localDiscoveryKey(old),localDiscoveryKey(enabled));
  assert.notEqual(localDiscoveryKey(old),localDiscoveryKey(createDefaultLocalAgentsConfig()));
  for (const [id,value] of [['opencode','true'],['codex',0],['agy',null],['external',true],['external',false]])
    assert.throws(() => parseLocalAgentsConfig({agents:{[id as string]:{enabled:true,autoParticipate:value}}}), /autoParticipate/);
});

test('empty settings → enable → refreshed inventory → select and bind → save and reload → actual rule selection', async () => {
  let snapshot: RoutingFormSnapshot = {status:'ready', writable:true, revision:1, value:{}};
  const form = {
    getSnapshot: () => snapshot, subscribe: () => () => {},
    async mutate(ops: readonly {value:unknown}[]) {
      snapshot = {...snapshot, revision:snapshot.revision!+1, value:{routing:parseRoutingConfig(ops[0]!.value)}};
      return true;
    },
  };
  const editor = new RoutingEditor(form);
  assert.equal(editor.getSnapshot().draft?.scenarioRoutes,undefined);
  const getConfig = () => snapshot.value?.routing?.localAgents ?? createDefaultLocalAgentsConfig();
  let probes=0;
  const discovery = new LocalAgentDiscovery({adapterRegistry:new AgentAdapterRegistry([{
    manifest: BUILTIN_AGENT_MANIFESTS.opencode,
    async probe() { probes++; return status(); },
    async executeTurn() { throw Error('inventory must not execute a task'); },
  }])});
  const route = localAgentStatusRoute(getConfig, discovery);
  async function inventory(query='') {
    const response = await route.fetch(new Request('https://fixture.invalid/api/octopus/status'+query));
    return (await response.json()).agents as LocalAgentStatus[];
  }
  assert.deepEqual((await inventory())[0]?.models,[]);
  assert.equal(probes,0);
  editor.edit({...editor.getSnapshot().draft!,localAgents:settings()});
  assert.equal(await editor.save(),true);
  assert.equal(snapshot.value?.routing?.scenarioRoutes,undefined);
  assert.deepEqual(await inventory('?snapshot=1'), []);
  assert.deepEqual(await discovery.probeAll(getConfig(),{route:{}}),[]);
  const view = createStatusView(async options => ({ok:true, fresh:true,
    agents:await inventory(options?.refresh ? '?refresh=1' : '?snapshot=1')}));
  await view.load(true);
  const agents=view.snapshot().agents!;
  assert.equal(probes,1);
  assert.equal(agents[0]!.models.find(m=>m.id===paid.id)?.openCode?.price,'paid');
  const ui = await createNativeUiLoader()('src/ui/ScenarioRoutes.tsx');
  const render = (active:RoutingEditor) => ui.render(React.createElement(
    ui.exports.ScenarioRoutes as React.ComponentType<Record<string,unknown>>, {
      editor:active, draft:active.getSnapshot().draft, t:makeT('en'), disabled:false, grants:[], status:view,
    }));
  const picker = (suffix='') => ui.controls.find(c => c.props.options &&
    c.props['aria-label'] === 'Development & refactoring · Primary'+suffix)!.props as unknown as OctopusSelectProps;
  render(editor);
  assert.equal(picker().searchable,true);
  const choice=picker().options.find(o=>o.label.includes(paid.id))!;
  assert.ok(!choice.disabled);
  assert.equal(choice.group,'OpenCode · opencode');
  picker().onChange!(choice.value);
  assert.match(render(editor),/Select a compatible legacy binding/);
  const selected=JSON.parse(choice.value);
  assert.ok(invalidOpenCodeChange(undefined,{engineering:{primary:selected}},agents[0]));
  const account=picker(' · '+en.routeLegacyBinding);
  assert.deepEqual([...account.options.filter(o=>!o.disabled).map(a=>a.value)],[accountId]);
  account.onChange!(accountId);
  render(editor);
  const toggles = ui.controls.filter(c => c.props['data-auto-agent']);
  assert.deepEqual(toggles.map(c => [c.props['data-auto-agent'],c.props.checked,c.props.disabled]),
    [['codex',true,false],['agy',true,false],['opencode',false,false]]);
  const toggle = toggles[2]!;
  assert.equal(toggle.props.checked,false);
  (toggle.props.onChange as Function)({currentTarget:{checked:true}});
  assert.equal(invalidOpenCodeChange(undefined,editor.getSnapshot().draft!.scenarioRoutes,agents[0]),false);
  assert.equal(await editor.save(),true);
  editor.dispose();
  const reopened=new RoutingEditor(form);
  assert.match(render(reopened),/opencode\/alpha-pro/);
  assert.equal(picker(' · '+en.routeLegacyBinding).value,accountId);
  assert.equal(getConfig().agents.opencode?.autoParticipate,true);
  const routes=reopened.getSnapshot().draft!.scenarioRoutes!;
  assert.deepEqual(routes,{engineering:{primary:endpoint}});
  const target=selectLocalAgentTarget(getConfig(),await inventory('?refresh=1'),{...request,scenarioRoutes:routes});
  assert.deepEqual([target.selectionMode,target.cliModel,target.accountId],['scenario-primary',paid.id,accountId]);
  assert.equal(invalidOpenCodeChange(undefined,routes,{...agents[0]!,accounts:[]}),true);
  assert.equal(invalidOpenCodeChange(routes,routes,undefined),false);
  reopened.setScenarioRule('engineering',{primary:{...endpoint,model:'missing/obsolete'}});
  assert.ok(render(reopened).includes(en.routeStaleModel));
  assert.ok(!picker().options.some(o=>o.value.includes('obsolete')));
  const longOption = picker().options.find(option => option.value.includes(local.id))!;
  assert.equal(local.id.length, 177);
  assert.equal(JSON.parse(longOption.value).model, local.id);
  assert.ok(!longOption.disabled);
  picker().onChange!(longOption.value);
  render(reopened);
  picker(' · '+en.routeLegacyBinding).onChange!(localId);
  assert.equal(await reopened.save(), true);
  const selectedLocal = selectLocalAgentTarget(getConfig(), await inventory(), { ...request,
    scenarioRoutes: snapshot.value!.routing!.scenarioRoutes! });
  assert.deepEqual([selectedLocal.cliModel, selectedLocal.accountId], [local.id, localId]);
  reopened.dispose();
});

test('a fresh user selects and saves the full keyless ID without an account or an unverified fallback', async () => {
  const config = settings();
  const agent = { ...status(), accounts: [], models: [free, paid, unknown, local] };
  const view = createStatusView(async () => ({ ok: true, fresh: true, agents: [agent] }));
  await view.load(true);
  let snapshot: RoutingFormSnapshot = { status: 'ready', writable: true, revision: 1,
    value: { routing: { ...createDefaultRoutingConfig(), localAgents: config } } };
  const editor = new RoutingEditor({
    getSnapshot: () => snapshot, subscribe: () => () => {},
    async mutate(ops: readonly {value:unknown}[]) {
      snapshot = { ...snapshot, revision: 2, value: { routing: parseRoutingConfig(ops[0]!.value) } };
      return true;
    },
  });
  const ui = await createNativeUiLoader()('src/ui/ScenarioRoutes.tsx');
  const render = () => ui.render(React.createElement(ui.exports.ScenarioRoutes as React.ComponentType<Record<string,unknown>>, {
    editor, draft: editor.getSnapshot().draft, t: makeT('en'), disabled: false, grants: [], status: view,
  }));
  render();
  const label = 'Development & refactoring · Primary';
  const picker = ui.controls.find(c => c.props['aria-label'] === label)!.props as unknown as OctopusSelectProps;
  const choices = picker.options.filter(o => o.value);
  assert.deepEqual(choices.map(o => o.label), ['OpenCode / ' + free.id]);
  picker.onChange!(choices[0]!.value);
  assert.doesNotMatch(render(), /Select a compatible|Legacy binding required/);
  assert.equal(ui.controls.filter(c => c.props.options && String(c.props['aria-label']).startsWith(label)).length, 1);
  const routes = editor.getSnapshot().draft!.scenarioRoutes;
  assert.ok(routes);
  assert.equal(invalidOpenCodeChange(undefined, routes, agent), false);
  assert.equal(await editor.save(), true);
  assert.deepEqual(snapshot.value!.routing!.scenarioRoutes, {
    engineering: { primary: { channel: 'local', agent: 'opencode', model: free.id } },
  });
  const choice = selectLocalAgentTarget(config, [agent], { ...request, scenarioRoutes: routes });
  assert.equal(choice.model, free.id);
  assert.equal(choice.accountId, undefined);
  editor.dispose();
});

test('read-only shell routing requires native tools, a verified sandbox and the registered projection', () => {
  const entry = { id:'studio/chat', label:'studio/chat', efforts:[],
    openCode:{ anonymous:false, price:'unknown', origin:'native', workspaceTool:true } } as const;
  const legacyRo = { ...BUILTIN_AGENT_MANIFESTS.opencode, executionBoundary: 'read-only' as const, supportsWorktreeConfinement: false, supportsMcpBridge: [] as const };
  const manifest = { ...legacyRo, workspaceOperations:{
    readOnly:['requiresDirectoryListing','requiresWorkspaceSearch'], writable:[],
  }} as const;
  const base: LocalAgentStatus = { ...status(), manifest, models:[free,{...entry,efforts:[]}],
    declared:{httpMcp:true,loadSession:true,resume:false,fork:false,image:false} };
  const choose = (status: LocalAgentStatus, extra = {}) => selectLocalAgentTarget(settings(true), [status], {
    ...request, constraints:{writeMode:'read-only',requiresShell:true}, manifests:{opencode:manifest}, ...extra,
  });
  const verified = {...base, verifiedReadOnlyShell:true as const};
  assert.equal(choose(verified).model,entry.id);
  assert.throws(() => choose(base), /requiresShell/);
  assert.throws(() => choose(verified, {agent:'opencode',requestedModel:free.id}), /requiresShell/);
  assert.throws(() => choose(verified, {manifests:{...BUILTIN_AGENT_MANIFESTS, opencode: { ...legacyRo, workspaceOperations: undefined }}}), /requiresShell/);
  assert.throws(() => choose({...verified,signedIn:false}));
  assert.throws(() => choose({...verified,declared:{...base.declared!,httpMcp:false}}), /requiresShell/);
  for (const openCodeUse of ['image','edit','context','skill'])
    assert.throws(() => choose(verified,{agent:'opencode',requestedModel:entry.id,openCodeUse}));
  assert.equal(choose(base,{constraints:{writeMode:'read-only',requiresWorkspaceSearch:true}}).model,entry.id);
});

test('automatic OpenCode can choose signed-in models alongside a keyless default, while explicit routes stay independent', () => {
  const signed = (id: string) => ({ id, label: id, efforts: [],
    openCode: { anonymous: false, price: 'unknown' as const, origin: 'native' as const } });
  const first = signed('plan/same'), second = signed('studio/same');
  const mixed = { ...status(), models: [{ ...free, isDefault: true }, first, second] };
  const auto = settings(true);
  const off = settings(false);
  const choose = (config: typeof auto, extra = {}) => selectLocalAgentTarget(config, [mixed], { ...request, ...extra });
  assert.equal(choose(auto).model, free.id, 'Signing in does not replace the existing keyless default');
  assert.throws(() => choose(auto, { constraints: { requireFreeOpenCode: true } }), /opencode_retired/);
  assert.equal(recommendScenarioRoutes([mixed], undefined, auto).engineering?.fallback?.model, first.id);
  const signedOnly = { ...mixed, models: [first, second] };
  assert.equal(selectLocalAgentTarget(auto, [signedOnly], request).nativeLogin, 'automatic');
  const routes = recommendScenarioRoutes([signedOnly], undefined, auto);
  assert.equal(routes.engineering?.primary?.model, first.id);
  assert.equal(routes.engineering?.fallback?.model, second.id);
  assert.equal(recommendScenarioRoutes([mixed], undefined, off).engineering?.primary, undefined);
  assert.throws(() => choose(off));
  assert.equal(choose(off, { agent: 'opencode', requestedModel: second.id }).nativeLogin, 'explicit');
  assert.equal(choose(off, { scenarioRoutes: routes }).model, first.id);
  assert.throws(() => choose(off, { agent: 'opencode', requestedModel: 'same' }));
  assert.throws(() => choose(auto, { agent: 'opencode', requestedModel: second.id, accountId }));
  assert.throws(() => choose(auto, { agent: 'opencode', requestedModel: first.id, constraints: { requiresMcpBridge: true } }), /opencode_mcp_handshake/);
  const verifiedMixed = { ...mixed, verifiedMcpBridge: 'http' as const, declared: { httpMcp: true, loadSession: true, resume: false, fork: false, image: false } };
  assert.equal(selectLocalAgentTarget(auto, [verifiedMixed], { ...request, agent: 'opencode', requestedModel: first.id, constraints: { requiresMcpBridge: true } }).model, first.id);
  assert.equal(selectLocalAgentTarget(auto, [{ ...mixed, models: [second] }], request).model, second.id);
});

test('manual handoff never preselects an opted-out fallback, even when the source is opted out', () => {
  const codex = {id:'codex',label:'Codex',enabled:true,available:true,probedAt:1,models:[{id:'test',label:'Test',efforts:[]}]};
  const agy = {...codex,id:'agy',label:'AGY',autoParticipate:false};
  const oc = status();
  assert.equal(suggestedHandoffTarget([codex,agy,oc],'agy'),'codex');
  assert.equal(suggestedHandoffTarget([codex,agy,oc],'codex'),'codex');
  const out = {...codex,autoParticipate:false};
  assert.equal(suggestedHandoffTarget([out,agy,oc],'codex'),'');
  assert.equal(suggestedHandoffTarget([out,agy,{...oc,autoParticipate:true}],'codex'),'opencode');
  assert.equal(suggestedHandoffTarget([{...oc,autoParticipate:true,models:[paid,unknown,keyed]}],'codex'),'');
});

test('automatic selection, previews and fill require opt-in and positive anonymous free evidence', () => {
  const s=status();
  for (const enabled of [undefined,false,true]) {
    const config=settings(enabled);
    const preview=scenarioPreviews([s],undefined,config).engineering!;
    const fill=recommendScenarioRoutes([s],undefined,config).engineering!;
    assert.equal(preview.primary?.endpoint.model,enabled ? free.id : undefined);
    assert.equal(fill.primary?.model,enabled ? free.id : undefined);
    assert.equal(fill.fallback,undefined);
    if (!enabled) assert.throws(()=>selectLocalAgentTarget(config,[s],request),LocalCandidatesUnavailable);
    else {
      const result=selectLocalAgentTarget(config,[s],request);
      assert.equal(result.model,free.id);
      assert.equal(result.accountId,undefined);
      assert.equal(result.explanation.excluded.length,5);
    }
  }
  const cfg=settings(true);
  for (const blocked of [
    {...s,models:s.models.filter(m=>m!==free)},
    {...s,models:[{id:witness.id,label:'legacy',efforts:[]}]},
    {...s,quota:{status:'exhausted' as const,windows:[],probedAt:1}},
  ]) {
    assert.throws(()=>selectLocalAgentTarget(cfg,[blocked],request),LocalCandidatesUnavailable);
    assert.deepEqual(recommendScenarioRoutes([blocked],undefined,cfg).engineering,{});
  }
  cfg.writePolicy='worktree';
  const fill=recommendScenarioRoutes([s],undefined,cfg);
  assert.equal(fill.engineering?.primary?.model,free.id);
  assert.equal(fill['code-review']!.primary?.model,free.id);
});

test('manual selection never guesses a provider, identity, CLI alias, or a billable default', () => {
  const s=status();
  const pick=(extra:Partial<LocalAgentSelectionRequest>,row=s)=>selectLocalAgentTarget(settings(true),[row],{...request,...extra});
  const agent='opencode';
  assert.equal(pick({agent}).model,free.id);
  assert.equal(pick({agent,accountId}).model,keyed.id);
  assert.throws(()=>pick({agent,requestedModel:unknown.id}));
  assert.equal(pick({agent,accountId,requestedModel:paid.id}).accountId,accountId);
  assert.equal(pick({agent,requestedModel:free.id}).accountId,undefined);
  for (const extra of [{agent,requestedModel:paid.id},{agent,requestedModel:keyed.id},{requestedModel:unknown.id},
    {agent,requestedModel:paid.id,accountId:personal}, {agent,requestedModel:'alpha'}, {agent,requestedModel:'Same name'},
    {agent,requestedModel:free.id,accountId},
    {agent,requestedModel:witness.id,constraints:{requireFreeOpenCode:true}},
  ]) assert.throws(()=>pick(extra));
  assert.equal(pick({agent,writeBoundary:'workspace-write' as const}).model,free.id);
  const paidOnly={...s,models:[paid,witness,unknown]};
  assert.throws(()=>pick({agent},paidOnly));
  assert.throws(()=>pick({agent,accountId},paidOnly));
  const other={...s,id:'codex',manifest:BUILTIN_AGENT_MANIFESTS.codex};
  assert.throws(()=>selectLocalAgentTarget(settings(true),[s,other],{...request,requestedModel:free.id}),/multiple local agents/);
  assert.throws(()=>selectLocalAgentTarget(settings(true),[s,other],{...request,accountId}),/multiple local agents/);
});

test('invalid pins cannot become anonymous or borrow another account catalog, in UI or admission', () => {
  const s=status();
  const same={...endpoint,model:free.id};
  for (const invalid of [{modelsComplete:false,models:[free.id]}, {modelsComplete:true,models:[]},
    {modelsComplete:true,models:[free.id],signedIn:false}, {modelsComplete:true,models:[free.id],quotaState:'exhausted' as const}]) {
    const row={...s,accounts:[{accountId,explicitOnly:true as const,...invalid}]};
    assert.deepEqual(namedOptions(row,false,free.id),[]);
    assert.equal(availableModelEfforts(row,free,accountId),undefined);
    assert.throws(()=>selectLocalAgentTarget(settings(true),[row],{...request,requestedModel:free.id,
      scenarioRoutes:{engineering:{primary:same}}}));
    for (const dict of [zh,en]) {
      const t=((key:keyof typeof en)=>dict[key]) as Translate;
      const options=localModelOptions([row],t);
      assert.deepEqual(options.map(o=>JSON.parse(o.value).model), [free.id]);
      assert.ok(options[0]?.detail?.includes(dict.routeAnonymous));
      assert.ok(!options.some(o=>o.label.includes(paid.id) || o.label.includes(unknown.id)));
    }
  }
});

test('an ineligible cache cannot prevent Codex recovery or leak OpenCode into a bound route', async () => {
  const cfg=settings(true);
  const oc=status();
  oc.models=oc.models.filter(m=>m.id!==free.id);
  let codexReady=false;
  let probes=0;
  const discovery=new LocalAgentDiscovery({adapterRegistry:new AgentAdapterRegistry([
    {manifest:BUILTIN_AGENT_MANIFESTS.opencode, async probe(){probes++;return oc;}, async executeTurn(){throw Error();}},
    {manifest:BUILTIN_AGENT_MANIFESTS.codex, async probe(){return {
      id:'codex',label:'Codex',enabled:true,available:codexReady,probedAt:Date.now(),
      models:codexReady?[{id:'gpt-test',label:'Test',efforts:[]}]:[],
    };}, async executeTurn(){throw Error();}},
  ])});
  await discovery.probeAll(cfg);
  assert.equal(discovery.automaticReady(cfg,'opencode'),false);
  codexReady=true;
  const retried=await discovery.probeAll(cfg,{dispatch:'auto'});
  assert.equal(selectLocalAgentTarget(cfg,retried,request).agent,'codex');
  const rule={primary:{channel:'local' as const,agent:'codex',model:'gpt-test'}};
  const before=probes;
  const scoped=await discovery.probeAll(cfg,{route:{rule},forceRefresh:true});
  assert.deepEqual(scoped.map(s=>s.id),['codex']);
  assert.equal(probes,before);
});

test('real local bindings and paid Zen grants stay separate across menus, preview, and admission', () => {
  const s = status();
  const config = settings(true);
  const choose = (row: LocalAgentStatus, modelId: string | undefined, pin: string) =>
    selectLocalAgentTarget(config, [row], { ...request, agent: 'opencode', accountId: pin,
      ...(modelId && { requestedModel: modelId }) });
  assert.deepEqual(namedOptions(s, false, local.id).map(a => a.value), [localId]);
  assert.equal(choose(s, local.id, localId).cliModel, local.id);
  assert.throws(() => choose(s, undefined, localId));
  assert.equal(namedOptions(s, false).some(a => a.value === localId), false);
  assert.equal(selectLocalAgentTarget(config, [s], { ...request, scenarioRoutes: {
    engineering: { primary: { ...endpoint, accountId: localId, model: local.id } },
  } }).cliModel, local.id);
  const expired = { [paid.id]: Date.now() - 1 };
  const live = { [paid.id]: Date.now() + 60_000 };
  const key = s.accounts![0]!;
  for (const patch of [
    { zenPaidUntil: expired }, { zenPaidUntil: {} }, { modelsComplete: false }, { accountId: 'work' },
    { origin: 'local' as const, zenPaidUntil: live }, { implicit: true as const }, { models: [keyed.id] },
  ]) {
    const candidate = { ...key, ...patch };
    const invalid = { ...s, accounts: [candidate] };
    assert.deepEqual(namedOptions(invalid, false, paid.id), []);
    assert.equal(availableModelEfforts(invalid, paid, candidate.accountId), undefined);
    assert.throws(() => choose(invalid, paid.id, candidate.accountId));
    assert.ok(invalidOpenCodeChange(undefined, { engineering: { primary: { ...endpoint, accountId: candidate.accountId } } }, invalid));
  }
  for (const row of [
    { ...local, openCode: { anonymous: false, price: 'unknown' as const } },
    { ...local, openCode: { anonymous: false, price: 'paid' as const, origin: 'zen' as const } },
    { ...paid, openCode: { anonymous: false, price: 'paid' as const, origin: 'local' as const } },
    { ...paid, openCode: { anonymous: false, price: 'paid' as const } },
    { ...paid, cliModel: 'opencode/alias' },
  ]) {
    const invalid = { ...s, models: [free, row], accounts: [{ ...key, models: [row.id], zenPaidUntil: { [row.id]: live[paid.id]! } }] };
    assert.deepEqual(namedOptions(invalid, false, row.id), []);
    assert.throws(() => choose(invalid, row.id, accountId));
  }
});

test('neither an account override alone nor a model exception can complete a paid pair', () => {
  const config = settings(true);
  const s = status();
  const agent = 'opencode';
  const unbound = { channel: 'local' as const, agent, model: paid.id };
  config.exceptions.push({ scope: '*', agent, model: paid.id });
  assert.notEqual(selectLocalAgentTarget(config, [s], { ...request, agent, accountId }).model, paid.id);
  for (const primary of [unbound, endpoint, { ...endpoint, accountId: personal }]) {
    const scenarioRoutes = { engineering: { primary } };
    assert.throws(() => selectLocalAgentTarget(config, [s], { ...request, agent, accountId, scenarioRoutes }));
    assert.throws(() => selectLocalAgentTarget(config, [s], { ...request, agent, accountId,
      requestedModel: paid.id, scenarioRoutes, constraints: { requireFreeOpenCode: true } }));
  }
});

test('a paid scenario fallback needs conclusive evidence that the primary is unavailable', () => {
  const primary = {channel:'local' as const, agent:'codex', model:'offline'};
  const scenarioRoutes = { engineering: { primary, fallback: endpoint } };
  const unavailable = { id:'codex', label:'Codex', enabled:true, available:false, models:[], probedAt:Date.now() };
  const select = (first: LocalAgentStatus) => selectLocalAgentTarget(settings(),[first,status()],{...request, scenarioRoutes});
  assert.throws(() => select(unavailable), /unconfirmed/);
  assert.equal(select({...unavailable,unavailableReason:'missing-executable'}).accountId, accountId);
});

test('OpenCode route picker shows model support separately from policy, identity and category', async () => {
  const ui = await createNativeUiLoader()('src/ui/ScenarioRoutes.tsx');
  const {routingConfigToDraft}=await import('../src/ui/routing-editor.ts');
  const cfg=settings(true);
  cfg.writePolicy='worktree';
  const native = {...free, openCode:{...free.openCode!, nativeChat:true as const},imageInput:false};
  const readonly = model('opencode/read',true,'free');
  const agents=[{...status(),models:[native,readonly]}];
  const view=createStatusView(async()=>({ok:true,agents,fresh:true}));
  await view.load(true);
  const local={channel:'local' as const,agent:'opencode',model:free.id};
  const render=(row:typeof local & {accountId?:string}, category='engineering') => {
    const draft=routingConfigToDraft({...createDefaultRoutingConfig(),localAgents:cfg,
      scenarioRoutes:{[category]:{primary:row}}});
    return ui.render(React.createElement(ui.exports.ScenarioRoutes as React.ComponentType<Record<string,unknown>>, {
      t:makeT('en'), draft, status:view, editor:{}, disabled:false, grants:[],
    })).replaceAll('&amp;', '&');
  };
  assert.ok(render(local).includes(en.ocTreeTurn));
  const picker=ui.controls.find(c=>c.props.options && c.props['aria-label']==='Development & refactoring · Primary')!.props as unknown as OctopusSelectProps;
  assert.ok(picker.options.find(o=>o.label.includes(native.id))?.detail?.includes(en.ocWriteCapable));
  assert.ok(picker.options.find(o=>o.label.includes(readonly.id))?.detail?.includes(en.localAgentsReadOnlyTag));
  assert.ok(render({...local,accountId:personal}).includes(en.ocNamedReadOnly));
  assert.ok(render({...local,model:readonly.id}).includes(en.ocWriteModelMissing));
  assert.ok(render(local,'code-review').includes(en.ocReadOnlyTurn));
  cfg.worktreeSyncUncommitted=true;
  assert.ok(render(local).includes(en.ocTreeTurn));
  cfg.writePolicy='workspace-write';
  assert.ok(render(local).includes(en.ocDirectTurn));
  assert.ok(render(local,'scout').includes(en.ocReadOnlyTurn));
});

test('OpenCode routes real effort values, preserving default-only and special entry points', () => {
  const tiered = { ...free, efforts: ['low', 'high'], openCode: { ...free.openCode!, declared: { tools: true, imageInput: false } } };
  const current = { ...status(), models: [tiered], declared: { loadSession: true, resume: true, fork: true, httpMcp: true, image: false },
    verifiedMcpBridge: 'http' as const };
  const choose = (extra: Partial<LocalAgentSelectionRequest> = {}) => selectLocalAgentTarget(settings(true), [current],
    { ...request, agent: 'opencode', requestedModel: free.id, ...extra });
  assert.equal(choose().cliEffort, 'high');
  assert.equal(choose({ requestedEffort: 'low' }).cliEffort, 'low');
  assert.equal(choose({ scenarioRoutes: { engineering: { effort: 'low' } } }).cliEffort, 'low');
  for (const openCodeUse of ['context', 'skill', 'resume'] as const)
    assert.equal(choose({ openCodeUse }).cliEffort, undefined);
  assert.throws(() => choose({ openCodeUse: 'edit' }), /opencode_denied/);
  const historical = { ...tiered, id: 'opencode/big-pickle' };
  current.models.push(historical);
  assert.equal(choose({ requestedModel: historical.id, openCodeUse: 'edit' }).cliEffort, undefined);
  assert.throws(() => choose({ requestedModel: historical.id, openCodeUse: 'edit', requestedEffort: 'low' }));
  assert.equal(choose({ constraints: { requiresMcpBridge: true } }).cliEffort, undefined);
  assert.equal(choose({ constraints: { requiresMcpBridge: true }, requestedEffort: 'high' }).cliEffort, 'high');
  assert.throws(() => choose({ requestedEffort: 'max' }));
  const textOnly = { ...tiered, openCode: { ...tiered.openCode, declared: { tools: false, imageInput: false } } };
  current.models = [textOnly];
  assert.throws(() => choose({ constraints: { requiresMcpBridge: true } }), /opencode_denied/);
  assert.equal(choose().cliEffort, 'high');
});

test('a paid grant or a local binding grants text only even with an injected tools declaration', () => {
  const s = status();
  for (const [entry, account] of [[paid, accountId], [local, localId]] as const) {
    const row = { ...entry, openCode: { ...entry.openCode!, declared: { tools: true, imageInput: false } } };
    const current = { ...s, models: [free, row], declared: { loadSession: true, resume: false, image: false, fork: false, httpMcp: true },
      verifiedMcpBridge: 'http' as const };
    const choose = (extra: Partial<LocalAgentSelectionRequest>) => selectLocalAgentTarget(settings(), [current],
      { ...request, agent: 'opencode', accountId: account, requestedModel: row.id, ...extra });
    assert.equal(choose({}).cliModel, row.id);
    for (const openCodeUse of ['skill', 'context'] as const)
      assert.throws(() => choose({ openCodeUse }), /opencode_denied/);
    assert.throws(() => choose({ constraints: { requiresMcpBridge: true } }), /opencode_denied/);
  }
});

test('native service, data and authentication failures cannot authorize cross-channel fallback', () => {
  const status = { id: 'opencode', enabled: true, label: 'OpenCode', available: false, models: [], probedAt: 1 };
  for (const code of ['opencode_service', 'opencode_data_directory', 'opencode_auth'] as const)
    assert.equal(confirmedUnavailable({ ...status, code }), false);
  for (const code of ['opencode_missing', 'opencode_model', 'opencode_sandbox'] as const)
    assert.equal(confirmedUnavailable({ ...status, code }), true);
  assert.equal(confirmedUnavailable({ ...status, unavailableReason: 'missing-executable' }), true);
});
