import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import { loadStatefulUiBundle, type RecordedControl } from './fixtures/stateful-ui.ts';
import { makeT } from './native-ui-helpers.ts';

const tEn = makeT('en');

test('the shared accounts disclosure respects the AGY leave guard and returns focus without editing routing', async t => {
  let focused = '';
  const h = await loadStatefulUiBundle(`
    export { LocalAgentsPanel } from './src/ui/LocalAgentsPanel.tsx';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const localAgents = createDefaultLocalAgentsConfig();
  `, { document:{getElementById:(id:string) => ({focus(){ focused=id; }})} });
  t.after(h.resetHooks);
  let leave: (() => void) | undefined;
  const render = () => h.render(h.exports.LocalAgentsPanel,{
    t:tEn,locale:'en',instance:'fixture',view:'agents',initialToolTab:'agy',disabled:false,
    savedAgents:h.exports.localAgents,draft:{localAgents:h.exports.localAgents,custom:[]},
    agyStatus:null,statusSnapshot:{agents:[],busy:false},
    onChange:()=>assert.fail('Account actions must not write the Octopus draft'),
    agyGuardRef:{current:{requestLeave(proceed:()=>void){ leave=proceed; }}},
    renderAgyConsole:()=>React.createElement('div',{'data-test-agy-console':true}),
  });
  const toggle = () => h.controls.find(c=>c.props['data-account-toggle']==='agy')!.props.onClick();
  assert.doesNotMatch(render().html,/data-test-agy-console/);
  toggle();
  assert.match(render().html,/data-test-agy-console/);
  toggle();
  assert.ok(leave);
  assert.match(render().html,/data-test-agy-console/);
  assert.equal(focused,'');
  leave();
  assert.doesNotMatch(render().html,/data-test-agy-console/);
  assert.equal(focused,'fixture-agy-accounts-toggle');
});

test('only pre-existing OpenCode bindings retain revocation and account-scoped Zen consent controls', async t => {
  const {accountService}=await import('./ui-flow-settings.browser.ts');
  const mock=accountService(false,true);
  const location=new URL('https://settings.test/');
  const h=await loadStatefulUiBundle(`
    export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';
  `, {
    AbortSignal, location, window:{location}, document:{baseURI:location.href},
    fetch:async (url:URL,init:RequestInit)=>mock.handle(url.href,init),
  });
  t.after(h.resetHooks);
  const inventory=async()=> (await mock.handle('https://settings.test/api/octopus/status')!.json()).agents[2];
  const props={agent:'opencode',zh:false,disabled:false,savedEnabled:true,live:true,status:await inventory(),
    expiresAt:Date.now()+60_000,bindings:()=>[],refresh:()=>{}};
  const render=()=>h.render(h.exports.ManagedAccounts,props);
  const button=(label:string,index=0)=>render().controls.filter(c=>c.tag==='button' && (c.props['aria-label']??c.text)===label)[index]!.props;
  const input=(type:string)=>render().controls.find(c=>c.tag==='input' && c.props.type===type)!.props;
  const click=(label:string,index=0)=>{
    const b=button(label,index);
    assert.ok(!b.disabled,label);
    b.onClick({currentTarget:{}});
  };
  const ready=async (text:string)=>t.waitFor(()=>assert.ok(render().html.includes(text),text));
  await ready('Manage legacy bindings');
  assert.doesNotMatch(render().html, /Add account|Bind local provider|type="password"/);
  assert.deepEqual(mock.state.actions,['opencode/hasBindings']);
  assert.doesNotMatch(render().html,/Research|studio/);
  click('Manage legacy bindings');
  await ready('Revoke binding');
  assert.doesNotMatch(render().html, /Add account|Bind local provider|type="password"/);
  assert.ok(props.status.models.some((m:{id:string})=>m.id==='studio/org/model:variant'));
  click('Revoke binding');
  click('Confirm removal');
  await ready('Removed. Review pinned scenarios.');
  props.status=await inventory();
  assert.ok(!props.status.models.some((m:{id:string})=>m.id==='studio/org/model:variant'));
  click('Paid models',1);
  assert.equal(button('Authorize for 24 hours').disabled,true);
  const paid='opencode/review-pro';
  const picker = render().controls.find(c=>c.tag==='picker' && c.props['aria-label']==='Choose a paid model')!;
  assert.equal(picker.props.value, '');
  assert.ok(picker.props.options.some((o:{value:string})=>o.value===paid));
  picker.props.onChange(paid);
  assert.equal(button('Authorize for 24 hours').disabled,true);
  input('checkbox').onChange({currentTarget:{checked:true}});
  click('Authorize for 24 hours');
  await ready('Authorized for 24 hours.');
  props.status=await inventory();
  const holders=()=>props.status.accounts.filter((a:{models:string[]})=>a.models.includes(paid)).map((a:{label:string})=>a.label);
  assert.deepEqual(holders(),['Research']);
  click('Paid models (1)');
  click('Revoke '+paid);
  await ready('Authorization revoked.');
  props.status=await inventory();
  assert.deepEqual(holders(),[]);
  assert.deepEqual(mock.state.actions,['hasBindings','list','remove','grantPaid','revokePaid'].map(a=>'opencode/'+a));
  assert.equal(mock.state.invalid,false);
});

test('provider view loads on mount, handles stale responses, empty results and retry, with no dispatch controls', async t => {
  const location = new URL('https://settings.test/');
  const calls: RequestInit[] = [];
  const pending = Promise.withResolvers<Response>();
  const aborted = Promise.withResolvers<Response>();
  const answer = () => Response.json({ partial:false, textEnabled:true, sources:[
    {integration:'google', providers:['google'], oauth:1, keys:2, env:1, settings:'private', models:[
      {ref:'google/alpha',enabled:true,text:true,image:true,tools:true,reasoning:true,token:'private'}]},
    {integration:'google-ai-plan',providers:['google-ai-plan'],oauth:0,keys:0,env:0,models:[
      {ref:'google-ai-plan/alpha',enabled:false,text:true,image:false,tools:false,reasoning:false}]},
  ]});
  const globals = { AbortSignal, location, document:{baseURI:location.href},
    fetch:async (url:URL, init:RequestInit) => {
      assert.equal(url.href, 'https://settings.test/api/octopus/opencode/providers');
      assert.deepEqual(JSON.parse(String(init.body)),{action:'readProviders'});
      assert.deepEqual([init.method,init.mode,init.credentials,init.cache,init.redirect],
        ['POST','same-origin','same-origin','no-store','error']);
      calls.push(init);
      if (calls.length === 1) return pending.promise;
      if (calls.length === 2) return Response.json({partial:false,sources:[]});
      if (calls.length === 4) return aborted.promise;
      return answer();
    } };
  const h = await loadStatefulUiBundle(`
    export { OpenCodeProviders, ControlledModels } from './src/ui/OpenCodeProviders.tsx';
    export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';
  `, globals);
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders, {zh,disabled:false});
  const click = (label:string) => {
    const b=render().controls.find(c=>c.text===label)!;
    assert.ok(b && !b.props.disabled,label);
    return b.props.onClick();
  };
  assert.match(render(true).html, /刷新供应商/);
  assert.equal(calls.length, 1);
  assert.equal(render().controls[0]!.props.disabled,true);
  pending.resolve(Response.json({error:'private'}, {status:409}));
  await t.waitFor(() => assert.match(render().html,/unverified/));
  assert.match(render().html,/unverified/);
  assert.doesNotMatch(render().html,/private/);
  await click('Refresh providers');
  assert.match(render().html,/Catalog not ready/);
  await click('Refresh providers');
  const result=render();
  assert.deepEqual(result.controls.map(c=>c.tag),['button', 'input']);
  assert.equal(result.controls[1]?.props.type, 'search');
  assert.equal(result.controls.some(c=>c.props.type==='checkbox'),false,'Mixed environment credentials cannot be authorized');
  assert.match(result.html,/Connected.*OAuth × 1.*API Key × 2.*Environment × 1/);
  assert.match(result.html,/No one-time text.*Mixed connections.*then refresh/);
  assert.match(result.html,/google\/alpha.*Image input.*Tools.*Discovered.*google-ai-plan\/alpha.*Disabled/);
  assert.doesNotMatch(result.html,/private|Save|Add account|type="password"/);
  assert.match(render(true).html,/已连接.*已发现/);
  const search = (value:string) => {
    render().controls.find(c => c.props.type === 'search')!.props.onChange({currentTarget:{value}});
    return render().html;
  };
  assert.match(search(' PLAN '), /google-ai-plan\/alpha/);
  assert.doesNotMatch(render().html, /google\/alpha/);
  assert.match(search('GOOGLE/ALP'), /google\/alpha/);
  assert.doesNotMatch(render().html, /google-ai-plan/);
  assert.match(search('missing'), /No matching providers or models/);
  assert.match(render(true).html, /未找到匹配的供应商或模型/);
  assert.match(search('alpha'), /Matching models · 2/);
  assert.equal(calls.length,3);
  const late = click('Refresh providers');
  assert.doesNotMatch(render().html,/google/);
  h.resetHooks();
  assert.equal(calls[3]!.signal?.aborted,true);
  aborted.resolve(answer());
  await late;
  assert.equal(calls.length,4);
  for (const base of ['https://other.test/', 'https://user:pass@settings.test/', 'file:///settings/']) {
    globals.document.baseURI=base;
    assert.match(render().html,/DSH owner.*same origin/);
    assert.match(render(true).html,/所有者.*同源/);
    assert.equal(render().controls.length,0);
  }
  assert.equal(calls.length,4);
});

test('native directory errors explain the protection requirement, hide private details and clear on retry', async t => {
  const location = new URL('http://192.168.1.50:3080/');
  let attempts = 0;
  const h = await loadStatefulUiBundle(`export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';`, {
    AbortSignal, location, document: { baseURI: location.href },
    fetch: async () => ++attempts <= 2
      ? Response.json({ error: 'opencode_state_directory', message: 'EACCES /private/secret',
        ...(attempts === 2 && { reason: 'group' }) }, {status:409})
      : Response.json({ partial: false, sources: [] }),
  });
  t.after(h.resetHooks);
  const render = (zh: boolean) => h.render(h.exports.OpenCodeProviders, { zh, disabled: false });
  await t.waitFor(() => assert.match(render(true).html, /无法验证/));
  const error = render(true);
  assert.match(error.html, /role="alert"[^>]*>无法验证 OpenCode 状态目录.*0700、0750、0755 可直接使用/);
  assert.match(render(false).html, /Cannot verify the OpenCode state directory.*0700, 0750 and 0755 work directly/);
  assert.doesNotMatch(error.html, /EACCES|private|opencode_state_directory|服务不可用或未通过校验/);
  assert.equal(attempts, 1);
  await error.controls.find(c => c.text === '刷新供应商')!.props.onClick();
  assert.match(render(true).html, /移除状态目录的组写权限.*同一挂载点.*0700/);
  assert.match(render(false).html, /Remove group write access.*0700.*same mount/);
  assert.doesNotMatch(render(false).html, /EACCES|private\/secret|opencode_state_directory/);
  await render(true).controls.find(c => c.text === '刷新供应商')!.props.onClick();
  assert.match(render(true).html, /目录暂未就绪/);
  assert.doesNotMatch(render(true).html, /无法验证 OpenCode 状态目录/);
  assert.equal(attempts, 3);
});

test('the provider view also shows a sanitized directory hint from login status', async t => {
  const location = new URL('https://settings.test/');
  const h = await loadStatefulUiBundle(`export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';`, {
    AbortSignal, location, document: { baseURI: location.href },
    fetch: async (url: URL) => url.pathname.endsWith('/providers')
      ? Response.json({ partial: false, sources: [] })
      : Response.json({ error: 'opencode_state_directory', reason: 'missing', message: 'ENOENT /private/secret' }, {status:409}),
  });
  t.after(h.resetHooks);
  const render = (zh: boolean) => h.render(h.exports.OpenCodeProviders, { zh, disabled: false, savedEnabled: true }).html;
  await t.waitFor(() => assert.match(render(true), /XDG_STATE_HOME.*已创建状态目录/));
  assert.match(render(false), /XDG_STATE_HOME.*created its state directory/);
  assert.doesNotMatch(render(false), /ENOENT|private\/secret|opencode_state_directory/);
});

test('OpenCode provider view shows writing support from the saved CLI handshake', async t => {
  const location = new URL('https://settings.test/');
  const ref = 'studio/chat';
  const h = await loadStatefulUiBundle(`export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';`, {
    AbortSignal, location, document: { baseURI: location.href },
    fetch: async (url: URL) => url.pathname.endsWith('/providers')
      ? Response.json({partial:false,sources:[{integration:'studio',providers:['studio'],oauth:1,keys:0,env:0,
          models:[{ref,enabled:true,tools:true,text:true,image:false,reasoning:false}]}]})
      : Response.json({enabled:true,providers:['studio'],models:[ref]}),
  });
  t.after(h.resetHooks);
  const render = (workspaceTool:boolean) => h.render(h.exports.OpenCodeProviders,{zh:true,disabled:false,savedEnabled:true,
    statusModels:[{id:ref,efforts:[],openCode:{origin:'native',price:'unknown',anonymous:false,workspaceTool}}]});
  await t.waitFor(() => assert.match(render(true).html,/可派单 · 支持写入/));
  assert.match(render(false).html,/可派单 · 只读/);
});

test('a failed legacy binding check can recover without reading the native service or account details', async t => {
  const location = new URL('https://settings.test/');
  const calls: string[] = [];
  const h = await loadStatefulUiBundle(`export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';`, {
    AbortSignal, location, document:{baseURI:location.href}, fetch:async (url:URL,init:RequestInit) => {
      calls.push(url.pathname+' '+String(init.body));
      if (calls.length === 1) return Response.json({error:'private'}, {status:409});
      if (calls.length === 2) return Response.json({});
      return Response.json({hasBindings:true});
    },
  });
  t.after(h.resetHooks);
  const render = (status?:unknown) => h.render(h.exports.ManagedAccounts, {
    agent:'opencode',zh:false,disabled:false,status,bindings:()=>[],refresh:assert.fail,
  });
  render();
  await t.waitFor(() => assert.match(render().html,/Retry binding check/));
  assert.doesNotMatch(render().html,/private|Manage legacy bindings/);
  assert.match(render({accounts:[{explicitOnly:true}]}).html,/Manage legacy bindings/);
  await render().controls[0]!.props.onClick();
  assert.match(render().html,/Retry binding check/);
  await render().controls[0]!.props.onClick();
  assert.match(render().html,/Manage legacy bindings/);
  assert.deepEqual(calls,Array(3).fill('/api/octopus/accounts/opencode {"action":"hasBindings"}'));
});

test('no legacy management for an empty index, including when a public model has the same name', async t => {
  const location = new URL('https://settings.test/');
  const calls:string[] = [];
  const h=await loadStatefulUiBundle(`
    export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';
    export { ControlledModels } from './src/ui/OpenCodeProviders.tsx';
  `, { AbortSignal, location, document:{baseURI:location.href}, fetch:async (url:URL,init:RequestInit)=>{
    calls.push(url.pathname+' '+String(init.body));
    return Response.json({hasBindings:false});
  }});
  t.after(h.resetHooks);
  const entry = (id:string,anonymous=true) => ({id,label:id,efforts:[],openCode:{price:'free',anonymous}});
  const status={id:'opencode',enabled:true,available:true,version:'2.5.1',command:'inert',
    models:[entry('opencode/alpha'),entry('opencode/named',false)]};
  const props = { agent:'opencode',zh:false,t:tEn,disabled:false,savedEnabled:true,live:true,status,
    bindings:()=>[],refresh:assert.fail,initialAdd:true };
  const render=()=>h.render(h.exports.ManagedAccounts,props);
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().html,'');
  const openRouting = t.mock.fn();
  const controlled=h.render(h.exports.ControlledModels,{...props,onOpenRouting:openRouting});
  assert.match(controlled.html,/opencode\/alpha/);
  assert.doesNotMatch(controlled.html,/named|google|[Aa]ccount|[Bb]inding/);
  assert.equal(controlled.controls.length, 1);
  assert.equal(controlled.controls[0]!.text, 'Go to Scenario routing');
  controlled.controls[0]!.props.onClick();
  assert.equal(openRouting.mock.callCount(), 1);
  assert.match(h.render(h.exports.ControlledModels,{...props,status:undefined}).html,/No Octopus dispatch channel/);
  assert.deepEqual(calls,['/api/octopus/accounts/opencode {"action":"hasBindings"}']);
});

test('a keyless Host without credential storage has no legacy management prompt', async t => {
  const location = new URL('https://settings.test/');
  const h = await loadStatefulUiBundle(`export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';`, {
    AbortSignal, location, document:{baseURI:location.href}, fetch: async () => Response.json({}, { status:404 }),
  });
  t.after(h.resetHooks);
  const render = () => h.render(h.exports.ManagedAccounts, { agent:'opencode', zh:true, disabled:false,
    status:{manifest:{multiAccount:false}}, bindings:()=>[], refresh:assert.fail });
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().html, '');
});

function escapeTextTask(controls: RecordedControl[], isComposing = false) {
  const section = controls.find(c => c.tag === 'section' && c.props.className.includes('dtr-native-text'))!;
  let prevented = false, stopped = false;
  section.props.onKeyDown({ key:'Escape', nativeEvent:{isComposing},
    preventDefault(){ prevented = true; }, stopPropagation(){ stopped = true; } });
  assert.equal(prevented, !isComposing);
  assert.equal(stopped, !isComposing);
}

test('manual native text reviews exact input, requires both consents, clears on close and never replays after stop', async t => {
  const location = new URL('http://192.168.31.130:3080/');
  const model = 'groq/openai/gpt-oss-120b', prompt = '  One request.\n原文  ';
  const offer = 'a'.repeat(48), ticket = 'b'.repeat(48);
  const calls: Array<{action:string; [key:string]:unknown}> = [];
  const copy = t.mock.fn(async (_text:string) => {});
  const answer = '<script>offline</script>';
  let pending: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  let active: AbortSignal | undefined;
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href}, navigator:{clipboard:{writeText:copy}},
    fetch:async (url:URL, init:RequestInit) => {
      assert.equal(url.href, location.href + 'api/octopus/opencode/providers');
      assert.deepEqual([init.method,init.credentials,init.mode,init.cache,init.redirect],
        ['POST','same-origin','same-origin','no-store','error']);
      const body = JSON.parse(String(init.body));
      calls.push(body);
      if (body.action === 'readProviders') return Response.json({ partial:false, textEnabled:true, sources:[
        {integration:'groq',providers:['groq'],keys:1,env:0,oauth:0,models:[
          {ref:model,textOffer:offer,enabled:true,text:true,image:false,tools:false,reasoning:false}]},
        {integration:'google-ai-plan',providers:['google-ai-plan'],keys:0,env:0,oauth:1,models:[
          {ref:'google-ai-plan/gemini-4-neon',textOffer:offer,enabled:true,text:true,image:false,tools:false,reasoning:false}]},
      ] });
      if (body.action === 'prepareText') {
        assert.deepEqual(body,{action:'prepareText',review:true,model,prompt,offer});
        return Response.json({model,ticket,expiresAt:Date.now()+60_000});
      }
      assert.deepEqual(body,{action:'sendText',model,prompt,ticket,confirmSend:true,allowRetries:true,acceptMultipleCharges:true});
      active = init.signal!;
      return pending ? pending.promise : Response.json({text:answer});
    },
  });
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders,{zh,disabled:false});
  const button = (name:string) => render().controls.find(c => c.tag==='button' && (c.props['aria-label'] ?? c.text)===name)!.props;
  const textarea = () => render().controls.find(c => c.tag==='textarea')!.props;
  const checkboxes = () => render().controls.filter(c => c.props.type==='checkbox');
  const consent = (i:number) => checkboxes()[i]!.props.onChange({currentTarget:{checked:true}});
  const prepare = async () => {
    await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
    assert.equal(render().controls.filter(c => c.text==='One-time text').length, 1);
    button('One-time text · '+model).onClick();
    textarea().onChange({currentTarget:{value:'apiKey: private-key'}});
    assert.equal(button('Review text').disabled,true);
    textarea().onChange({currentTarget:{value:prompt}});
    await button('Review text').onClick();
    assert.equal(textarea().value,prompt);
    assert.equal(textarea().readOnly,true);
    assert.match(render(true).html,/Groq.*OpenCode 选择当前 API Key.*自动重试.*3 次.*多次费用/s);
    assert.ok(render().html.includes(model));
    assert.equal(checkboxes().length,2);
    assert.ok(checkboxes().every(c=>!c.props.checked));
    assert.doesNotMatch(render().html, /aaaaaaaaaaaaa|bbbbbbbbbbbb/);
  };
  const send = () => button('Confirm and send this task');
  await prepare();
  await send().onClick();
  consent(0);
  await send().onClick();
  assert.deepEqual(calls.map(c=>c.action),['readProviders','prepareText']);
  consent(1);
  button('Edit text').onClick();
  await button('Review text').onClick();
  assert.ok(checkboxes().every(c=>!c.props.checked));
  consent(1);
  assert.ok(send().disabled);
  consent(0);
  const start = send().onClick;
  await Promise.all([start(), start()]);
  assert.equal(calls.filter(c=>c.action==='sendText').length,1);
  assert.equal(textarea().value,answer);
  assert.doesNotMatch(render().html, /<script>|原文/);
  await button('Copy result').onClick();
  assert.equal(copy.mock.calls[0]!.arguments[0],answer);
  button('Close and clear').onClick();
  assert.doesNotMatch(render().html,/offline|原文|gpt-oss/);

  for (const reason of ['stop','escape','unmount','error','ambiguous','refused']) {
    h.resetHooks();
    pending = Promise.withResolvers<Response>();
    await prepare();
    consent(0); consent(1);
    const started = send().onClick();
    assert.ok(active && !active.aborted);
    if (reason === 'escape') {
      escapeTextTask(render().controls, true);
      assert.ok(!active.aborted);
      escapeTextTask(render().controls);
      assert.match(render(true).html, /结果未知.*计费/);
    }
    if (reason === 'stop') button('Stop').onClick();
    if (reason === 'unmount') h.resetHooks();
    if (reason === 'stop' || reason === 'unmount' || reason === 'escape') assert.ok(active.aborted);
    pending.resolve(reason === 'ambiguous' ? Response.json({error:'private upstream'}, {status:409})
      : reason === 'refused' ? Response.json({error:'text_unavailable'}, {status:409})
      : reason === 'error'
      ? Response.json({error:'private upstream'}, {status:502})
      : Response.json({text:'late answer'}));
    await started;
    assert.doesNotMatch(render().html,/late answer|private upstream|原文|Confirm and send/);
    assert.deepEqual(render().controls.filter(c=>c.tag==='button').map(c=>c.text),
      [reason === 'unmount' ? 'Loading…' : 'Close and clear']);
    if (reason === 'refused') assert.match(render().html,/Preflight failed/);
    else if (reason !== 'unmount') assert.match(render().html,/Outcome unknown.*will not resend/);
  }
  assert.equal(calls.filter(c=>c.action==='sendText').length,7);
});

test('Google AI Plan stays view-only through search and draft recovery alongside the same API key model', async t => {
  const location = new URL('https://settings.test/');
  const model = 'google/gemini-4-neon', prompt = '  original text\n';
  const row = {ref:model,enabled:true,text:true,image:false,tools:true,reasoning:true};
  const first = '1'.repeat(48), next = '2'.repeat(48);
  const plan = {integration:'google-ai-plan',providers:['google-ai-plan'],keys:0,oauth:1,env:0,
    models:[{...row,ref:'google-ai-plan/gemini-4-neon',textOffer:next}]}; // forged offer
  const key = (textOffer:string, oauth=0) => ({integration:'google',providers:['google'],keys:1,oauth,env:0,
    models:[{...row,textOffer},{...row,ref:'google/gemini-unverified'}]});
  const catalogs = [[plan,key(first)], [plan], [key(next,1),plan], [key(next),plan]];
  const calls:unknown[] = [];
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href},
    fetch:async (_url:URL, init:RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push(body);
      if (body.action === 'readProviders') return Response.json({partial:false,textEnabled:true,sources:catalogs.shift()});
      return body.offer === first ? Response.json({error:'review_required'},{status:409})
        : Response.json({model,ticket:'a'.repeat(48),expiresAt:Date.now()+60_000});
    },
  });
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders,{zh,disabled:false});
  const button = (label:string) => render().controls.find(c=>c.tag==='button' && c.text===label)!.props;
  const search = (value:string) => render().controls.find(c=>c.props.type==='search')!.props.onChange({currentTarget:{value}});
  const textarea = () => render().controls.find(c=>c.tag==='textarea')!.props;
  await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
  assert.match(render(true).html,/google-ai-plan.*OAuth × 1.*不支持单次文本.*Ultra.*套餐额度/);
  assert.match(render().html,/API Key × 1.*One-time text 1.*current Google API key.*gemini-unverified.*No one-time text/);
  search('Ultra');
  assert.match(render().html,/No one-time text.*Google AI Plan.*google-ai-plan\/gemini-4-neon/);
  assert.doesNotMatch(render().html,/google\/gemini|<button[^>]+One-time text/);
  search('gemini-unverified');
  assert.match(render(true).html,/当前搜索结果不支持单次文本/);
  assert.match(render().html,/Clear the search/);
  assert.doesNotMatch(render().html,/Check the built-in Google API key|<button[^>]+One-time text/);
  search('gemini-4-neon');
  assert.match(render().html,/Matching models · 2/);
  assert.deepEqual(render().controls.filter(c=>c.text==='One-time text').map(c=>c.props['aria-label']),['One-time text · '+model]);
  button('One-time text').onClick();
  textarea().onChange({currentTarget:{value:prompt}});
  await button('Review text').onClick();
  for (let i=0; i<3; i++) {
    assert.match(render(true).html,/原文已保留.*Google API Key.*AI Plan/);
    assert.equal(textarea().readOnly,true);
    assert.equal(textarea().value,prompt);
    await button('Refresh the catalog').onClick();
  }
  assert.equal(textarea().readOnly,false);
  assert.equal(textarea().value,prompt);
  await button('Review text').onClick();
  const read = {action:'readProviders'};
  const review = (offer:string) => ({action:'prepareText',model,prompt,offer,review:true});
  assert.deepEqual(calls,[read,review(first),read,read,read,review(next)]);
  assert.equal(button('Confirm and send this task').disabled,true);
});

test('saved-off native text stays read-only and an expired review cannot send', async t => {
  const location = new URL('https://settings.test/');
  const model = 'deepseek/deepseek-flash';
  let enabled = false;
  let now = 1000;
  let expire: (() => void) | undefined;
  const actions: string[] = [];
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href},
    Date:class extends Date { static now() { return now; } },
    setTimeout(fn:()=>void, delay:number) { assert.equal(delay,60_000); expire = fn; return 1; },
    clearTimeout() {},
    fetch:async (_url:URL, init:RequestInit) => {
      const body = JSON.parse(String(init.body));
      actions.push(body.action);
      if (body.action === 'readProviders') return Response.json({partial:false, textEnabled:enabled, sources:[
        {integration:'deepseek',providers:['deepseek'],keys:1,env:0,oauth:0,models:[
          {ref:model,textOffer:'d'.repeat(48),enabled:true,text:true,image:false,tools:false,reasoning:true}]},
      ]});
      assert.equal(body.action,'prepareText');
      return Response.json({model,ticket:'a'.repeat(48),expiresAt:now+60_000});
    },
  });
  t.after(h.resetHooks);
  const render = () => h.render(h.exports.OpenCodeProviders,{zh:false,disabled:false});
  const button = (label:string) => render().controls.find(c => c.tag==='button' && c.text===label)!.props;
  await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
  assert.match(render().html,/Enable and save OpenCode/);
  assert.ok(!render().controls.some(c=>c.text==='One-time text'));
  enabled = true;
  await button('Refresh providers').onClick();
  button('One-time text').onClick();
  render().controls.find(c => c.tag==='textarea')!.props.onChange({currentTarget:{value:'synthetic'}});
  await button('Review text').onClick();
  for (const check of render().controls.filter(c=>c.props.type==='checkbox')) check.props.onChange({currentTarget:{checked:true}});
  const send = button('Confirm and send this task');
  assert.equal(send.disabled,false);
  now += 60_000;
  expire!();
  await send.onClick();
  assert.match(render().html,/Confirmation expired/);
  button('Edit text').onClick();
  await button('Review text').onClick();
  assert.ok(render().controls.filter(c=>c.props.type==='checkbox').every(c=>!c.props.checked));
  assert.deepEqual(actions,['readProviders','readProviders','prepareText','prepareText']);
});

test('failed or cancelled review keeps the draft and requires a new offer for the exact same model', async t => {
  const location = new URL('https://settings.test/');
  const model = 'groq/openai/gpt-oss-120b';
  const prompt = '  Begin\n' + '保留原文和换行。\n'.repeat(250) + 'End  ';
  const first = '1'.repeat(48), second = '2'.repeat(48), third = '3'.repeat(48);
  const catalog = (ref: string, textOffer: string, enabled = true) => {
    const integration = ref.split('/')[0]!;
    return Response.json({partial:false, textEnabled:true, sources:[{integration, providers:[integration],
      keys:1, env:0, oauth:0, models:[{ref,textOffer,enabled,text:true,image:false,tools:false,reasoning:true}]}]});
  };
  const late = Promise.withResolvers<Response>();
  const ticket = () => Response.json({model,ticket:'f'.repeat(48),expiresAt:Date.now()+60_000});
  const replies = [catalog(model, first), Response.json({error:'review_required'}, {status:409}),
    catalog('groq/openai/gpt-oss-20b',second), catalog('mistral/openai/gpt-oss-120b',second),
    catalog(model,second,false), catalog(model,first), catalog(model,second), late.promise, catalog(model,third), ticket()];
  const calls: unknown[] = [];
  let signal: AbortSignal | undefined;
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href},
    fetch:async (_url:URL, init:RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      signal = init.signal!;
      return replies.shift();
    },
  });
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders,{zh,disabled:false});
  const button = (name:string) => render().controls.find(c => c.tag==='button' && c.text===name)!.props;
  const textarea = () => render().controls.find(c => c.tag==='textarea')!.props;
  const read = {action:'readProviders'};
  const prepare = (offer:string) => ({action:'prepareText',review:true,model,prompt,offer});
  const renew = () => button('Refresh the catalog').onClick();
  await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
  button('One-time text').onClick();
  assert.doesNotMatch(render().html,/5 minutes/);
  assert.doesNotMatch(render(true).html,/5 分钟/);
  textarea().onChange({currentTarget:{value:prompt}});
  await button('Review text').onClick();
  assert.deepEqual(calls,[read,prepare(first)]);
  for (let i = 0; i < 5; i++) {
    assert.equal(textarea().value,prompt);
    assert.equal(textarea().readOnly,true);
    assert.deepEqual(render().controls.filter(c=>c.tag==='button').map(c=>c.text),['Close and clear','Refresh the catalog']);
    await renew();
    assert.equal(calls.length,3+i);
    assert.deepEqual(calls.at(-1),read);
    assert.ok(render().html.includes(model));
  }
  assert.equal(textarea().readOnly,false);
  assert.equal(textarea().value,prompt);
  const pending = button('Review text').onClick();
  assert.deepEqual(calls.at(-1),prepare(second));
  escapeTextTask(render().controls,true);
  assert.equal(signal?.aborted,false);
  escapeTextTask(render().controls);
  assert.equal(signal?.aborted,true);
  late.resolve(ticket());
  await pending;
  assert.equal(textarea().value,prompt);
  assert.match(render(true).html,/原文已保留/);
  await renew();
  assert.deepEqual(calls.at(-1),read);
  assert.equal(textarea().value,prompt);
  await button('Review text').onClick();
  assert.deepEqual(calls.at(-1),prepare(third));
  const checks = render().controls.filter(c=>c.props.type==='checkbox');
  assert.equal(checks.length,2);
  assert.ok(checks.every(c => !c.props.checked));
  assert.ok(button('Confirm and send this task').disabled);
  button('Close and clear').onClick();
  assert.doesNotMatch(render().html,/保留原文和换行|gpt-oss-120b/);
  assert.equal(calls.length,11);
  assert.deepEqual(calls.at(-1), read);
});

test('the provider view distinguishes expired credentials and fetches only explicit Console usage', async t => {
  const location = new URL('https://settings.test/');
  const requests: string[] = [];
  const h = await loadStatefulUiBundle(`export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';`, {
    AbortSignal, location, document:{baseURI:location.href},
    fetch:async (_: URL, init: RequestInit) => {
      const {action} = JSON.parse(String(init.body));
      requests.push(action);
      if (action==='readProviders') return Response.json({partial:false,sources:[
        {integration:'studio',providers:['studio'],oauth:0,keys:0,env:0,needsAuth:1,models:[]},
        {integration:'opencode-go',providers:['opencode-go'],oauth:1,keys:0,env:0,models:[]},
      ]});
      if (action==='readUsage') {
        const meter = {percent:19,limited:false,resetsAt:1800000000000};
        return Response.json({go:{weekly:meter,monthly:meter,rolling:meter},budgets:3,reached:1,private:'invalid-key'});
      }
      return Response.json({enabled:true,models:[],providers:[]});
    },
  });
  t.after(h.resetHooks);
  const render = () => h.render(h.exports.OpenCodeProviders,{zh:true,disabled:false,savedEnabled:true});
  await t.waitFor(()=>assert.match(render().html,/需重新登录 × 1/));
  assert.equal(requests.includes('readUsage'),false);
  await render().controls.find(c=>c.text.includes('查询 OpenCode Go'))!.props.onClick();
  assert.match(render().html,/本周.*19%.*Console 共 3 项预算，1 项达到上限/);
  assert.doesNotMatch(render().html,/invalid-key/);
  assert.equal(requests.filter(a=>a==='readUsage').length,1);
});
