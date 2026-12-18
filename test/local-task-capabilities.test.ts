import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyReadOnlyGuidance, requiredOperations } from '../src/core/local-task-capabilities.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultLocalAgentsConfig, LocalCandidatesUnavailable,
  selectLocalAgentTarget, type LocalAgentStatus, type TaskConstraints } from '../src/core/local-agents.ts';
import {
  localAgentHandoffRoute,
  localAgentQueueRoute,
  localAgentResumeRoute,
  workbenchRoute,
} from '../src/adapter/dsh/local-agent-run-routes.ts';

test('read-only AGY guides known paths, actual bridge tools and the applicable native listing path', () => {
  const cwd = '/project with spaces';
  const offline = agyReadOnlyGuidance(cwd, false);
  assert.ok(offline.includes(cwd));
  assert.match(offline, /absolute path/);
  assert.match(offline, /parent for paths or excerpts/);
  assert.doesNotMatch(offline, /find \.|mnemon|web_fetch|dsh_call_tool/);
  const attached = agyReadOnlyGuidance(cwd, false, {toolNames:['read_image','dsh_discover_tools','dsh_call_tool'], lazyToolNames:['mnemon_document_search']}, { explicitPaths: ['/tmp/rubric.md'], hasSkillRoots: true });
  assert.match(attached, /General shell execution is unavailable/);
  const confined = agyReadOnlyGuidance(cwd, true);
  assert.match(confined, /read-only workspace inspection/);
  assert.doesNotMatch(confined, /General shell execution is unavailable/);
  assert.match(attached, /read_image to inspect a known image/);
  assert.match(attached, /mnemon_document_search via dsh_discover_tools\/dsh_call_tool to search project documents/);
  assert.match(attached, /Additional permitted read-only paths for this turn: "\/tmp\/rubric\.md"/);
  assert.match(attached, /Installed DSH skill directories are also readable/);
  assert.match(attached, /do not stop silently/);
  assert.doesNotMatch(attached, /web_fetch|mnemon_recall|named skill/);
});

test('workspace requirements filter the configured chain by effective boundary and approval', () => {
  const config = createDefaultLocalAgentsConfig();
  const statuses = Object.values(BUILTIN_AGENT_MANIFESTS).map(manifest => ({
    id:manifest.id, label:manifest.id, manifest, probedAt:1, enabled:true, available:true,
    models:[{id:manifest.id, label:manifest.label, efforts:[]}],
  }));
  const route = { category:'scout', scenario:{workload:'repository-code', depth:'routine', focus:'none', image:false, minContextTokens:0},
    scenarioRoutes:{scout:{primary:{channel:'local',agent:'agy',model:'agy'},fallback:{channel:'local',agent:'codex',model:'codex'}}} } as const;
  const requirements = {requiresShell:true, requiresDirectoryListing:true, requiresWorkspaceSearch:true};
  for (const key of requiredOperations(requirements)) {
    const constraints = {writeMode:'read-only' as const, [key]:true};
    assert.equal(selectLocalAgentTarget(config, statuses, {...route, constraints}).agent, 'agy');
    const fileOnly = selectLocalAgentTarget(config, statuses, {...route, approvalPolicy:'file-only', constraints});
    assert.equal(fileOnly.agent, 'codex');
    const legacy = selectLocalAgentTarget(config, statuses, {...route, approvalPolicy:'review', constraints});
    assert.equal(legacy.agent, 'codex');
    assert.deepEqual(legacy.explanation.excluded[0]?.missingOperations, [key]);
    assert.ok(fileOnly.explanation.excluded.some(e => e.agent === 'agy' && e.detail.includes(key)));
    assert.deepEqual(fileOnly.explanation.excluded[0]?.missingOperations, [key]);
    assert.throws(() => selectLocalAgentTarget(config, statuses, {...route, agent:'agy', approvalPolicy:'file-only', constraints}), /Supply known workspace file paths/);
  }
  const unconfinedStatuses = statuses.map(s => s.id === 'agy' ? {...s, manifest:{...s.manifest, workspaceOperations:{readOnly:[], writable:[]}}} : s);
  assert.equal(selectLocalAgentTarget(config, unconfinedStatuses, {...route, constraints:{writeMode:'read-only', requiresWorkspaceSearch:true}}).agent, 'codex');
  assert.equal(selectLocalAgentTarget(config, statuses, {...route, constraints:{writeMode:'worktree',...requirements}}).agent,'agy');
  assert.throws(() => selectLocalAgentTarget(config, statuses, {...route, agent:'agy', approvalPolicy:'file-only',
    constraints:{writeMode:'workspace-write', requiresShell:true}}), /requiresShell/);
  assert.equal(selectLocalAgentTarget(config, statuses, {...route, constraints:{requiresShell:false}}).agent,'agy');
});

test('preview, start and resume HTTP boundaries preserve declarations and reject invalid booleans', async () => {
  const flags = {requiresDirectoryListing:true, requiresWorkspaceSearch:true, requiresShell:false,
    requiresStrictReadOnly:true, requiresResume:true, requiresMcpBridge:true, requiresWorktree:false};
  const request = (body:object) => new Request('http://localhost/',{method:'POST',body:JSON.stringify(body)});
  for (const kind of ['start','preview'] as const) {
    let received;
    const route = workbenchRoute(kind, {[kind]:async (args:unknown) => {received=args; return {ok:false,refused:true,error:'fixture'};}});
    const body = kind === 'start' ? {...flags,prompt:'inspect'} : {...flags,requiresAdditionalReadRoots:true,requiresImageAttachment:true};
    assert.equal((await route.fetch(request(body))).status,200);
    assert.deepEqual(received,body);
    assert.equal((await route.fetch(request({...body,requiresShell:'true'}))).status,400);
    assert.equal((await route.fetch(request({...body,requiresImageAttachment:'true'}))).status,400);
    assert.equal((await route.fetch(request({...body,readPaths:['private']}))).status,400);
  }
  const resume = localAgentResumeRoute({resume:async (runId,_prompt,options) => {
    assert.deepEqual(options?.constraints,flags);
    return {ok:true,runId,turn:2};
  }});
  assert.equal((await resume.fetch(request({runId:'id',prompt:'continue',...flags}))).status,200);
  assert.equal((await resume.fetch(request({runId:'id',prompt:'continue',requiresShell:1}))).status,400);
  assert.equal((await resume.fetch(request({runId:'id',prompt:'continue',constraints:flags}))).status,400);
  for (const route of [localAgentQueueRoute({queue:async () => assert.fail('queue dropped a constraint')}),
    localAgentHandoffRoute({handoff:async () => assert.fail('handoff dropped a constraint')})]) {
    const args = { runId:'id', prompt:'continue', action:'enqueue', targetAgent:'codex' };
    for (const options of [{requiresStrictReadOnly:true}, {constraints:flags}, {requiresMcpBridge:true}]) {
      const response = await route.fetch(request({...args,...options}));
      assert.equal(response.status,400);
      assert.match((await response.json()).error,/immutable_run_binding|unsupported_handoff_constraints/);
    }
  }
});

test('an anonymous vision adapter needs explicit input bindings, independent of model name and probe failures', () => {
  const config = createDefaultLocalAgentsConfig();
  const manifest = { id: 'fourth', label: 'Fourth', atlasProvider: 'openai-codex', multiAccount: false, quotaGranularity: 'none',
    supportsStrictReadOnly: false, supportsWorktreeConfinement: false, supportsMcpBridge: [], supportsLiveSteer: false,
    supportsNativeResume: true } as const;
  const model = { id: 'gpt-6.2-sol', label: 'Vision', efforts: [], imageInput: true };
  const fourth: LocalAgentStatus = { id: manifest.id, label: manifest.label, manifest, available: true, enabled: true, probedAt: 1, models: [model] };
  const choose = (constraints: TaskConstraints, statuses = [fourth]) => selectLocalAgentTarget(config, statuses, {
    constraints, category: 'deep', scenario: { workload: 'general', depth: 'routine', image: false, focus: 'none', minContextTokens: 0 },
  });
  assert.equal(choose({}).agent, 'fourth');
  assert.equal(choose({requiresImage:true}).agent, 'fourth');
  const both = {requiresImageAttachment:true,requiresAdditionalReadRoots:true};
  assert.throws(() => choose(both), err => err instanceof LocalCandidatesUnavailable && /readPaths.*imagePaths/.test(err.message));
  const wired = {...fourth, manifest:{...manifest,supportsImageAttachments:true,supportsAdditionalReadRoots:true}};
  assert.equal(choose(both,[wired]).agent,'fourth');
  assert.throws(() => choose(both,[{...wired,manifest:{...wired.manifest,mcpBridgeScope:'read-only'}}]), /readPaths/);
  assert.throws(() => choose(both,[{...wired,models:[{...model,imageInput:false}]}]), /does not support image input/);
  const unknown = {...wired,available:false,models:[]};
  assert.throws(() => choose(both,[unknown]), err => err instanceof Error && !(err instanceof LocalCandidatesUnavailable)
    && /readiness unconfirmed/.test(err.message));
  const fake = {...fourth, id:'agy',manifest:{...BUILTIN_AGENT_MANIFESTS.agy,supportsStrictReadOnly:false,supportsWorktreeConfinement:false}};
  assert.equal(choose({},[fake]).agent,'agy');
  assert.throws(() => choose({requiresStrictReadOnly:true},[fake]), /strict read-only/);
});

test('only real attachments use per-account peer image evidence, including on a locked account', () => {
  const model = { id: 'gemini-4-neon', label: 'Neon', efforts: [], imageInput: true };
  const status = { id:'agy',label:'AGY',enabled:true,available:true,probedAt:1,models:[model],accounts:[
    {accountId:'text',signedIn:true,preferred:true,supportsImageAttachments:false},
    {accountId:'vision',signedIn:true,supportsImageAttachments:true},
  ] };
  const request = {category:'scout',scenario:{workload:'general',depth:'routine',focus:'none',image:true,minContextTokens:0}} as const;
  const config = createDefaultLocalAgentsConfig();
  const constraints = {requiresImageAttachment:true};
  assert.equal(selectLocalAgentTarget(config,[status],request).accountId,'text');
  assert.equal(selectLocalAgentTarget(config,[status],{...request,constraints}).accountId,'vision');
  assert.throws(() => selectLocalAgentTarget(config,[status],{...request,constraints,accountId:'text'}), /image attachments/);
  const unprobed = {...status,accounts:[{accountId:'unprobed',signedIn:true}]};
  assert.equal(selectLocalAgentTarget(config,[unprobed],{...request,constraints}).accountId,'unprobed');
});

test('an optional key inventory cannot replace anonymous turns, even on an extension adapter', () => {
  const config = createDefaultLocalAgentsConfig();
  const manifest = { ...BUILTIN_AGENT_MANIFESTS.codex, id: 'fourth', multiAccount: true };
  const status: LocalAgentStatus = {
    id: manifest.id, label: 'Fourth', enabled: true, available: true, probedAt: 1,
    manifest: { ...manifest, anonymousWithExplicitKeys: true },
    models: [{ id: 'text', label: 'Text', efforts: [] }],
    accounts: [{ accountId: 'optional', explicitOnly: true }],
  };
  const request = { category: 'scout', agent: manifest.id,
    scenario: { workload: 'general', depth: 'routine', focus: 'none', image: false, minContextTokens: 0 } } as const;
  const pin = { ...request, accountId: 'optional' };
  assert.equal(selectLocalAgentTarget(config, [status], request).accountId, undefined);
  assert.equal(selectLocalAgentTarget(config, [status], { ...request, implicitOnly: true }).accountId, undefined);
  assert.equal(selectLocalAgentTarget(config, [status], pin).accountId, 'optional');
  assert.throws(() => selectLocalAgentTarget(config, [{ ...status, manifest }], pin), /signed out/);
  const exhausted: LocalAgentStatus = { ...status, accounts: [{ accountId: 'optional', explicitOnly: true, quotaState: 'exhausted' }] };
  assert.throws(() => selectLocalAgentTarget(config, [exhausted], pin), /exhausted/);
});
