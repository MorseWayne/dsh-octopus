import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyReadOnlyGuidance, requiredOperations } from '../src/core/local-task-capabilities.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultLocalAgentsConfig, selectLocalAgentTarget } from '../src/core/local-agents.ts';
import { createLegacyAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import { localAgentResumeRoute, workbenchRoute } from '../src/adapter/dsh/local-agent-tracker.ts';

test('read-only AGY guides known paths, actual bridge tools and the applicable native listing path', () => {
  const cwd = '/project with spaces';
  const offline = agyReadOnlyGuidance(cwd, false);
  assert.ok(offline.includes(cwd));
  assert.match(offline, /absolute path/);
  assert.match(offline, /parent for paths or excerpts/);
  assert.doesNotMatch(offline, /find \.|mnemon|web_fetch|dsh_call_tool/);
  const attached = agyReadOnlyGuidance(cwd, 'literal', {toolNames:['read_image','dsh_discover_tools','dsh_call_tool'], lazyToolNames:['mnemon_document_search']}, { explicitPaths: ['/tmp/rubric.md'], hasSkillRoots: true });
  assert.match(attached, /find \. -maxdepth 2 -type f/);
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
    assert.ok(fileOnly.explanation.excluded.some(e => e.agent === 'agy' && e.detail.includes(key)));
    assert.throws(() => selectLocalAgentTarget(config, statuses, {...route, agent:'agy', approvalPolicy:'file-only', constraints}), /Supply known workspace file paths/);
  }
  const unconfinedStatuses = statuses.map(s => s.id === 'agy' ? {...s, manifest:{...s.manifest, workspaceOperations:{readOnly:[], writable:[]}}} : s);
  assert.equal(selectLocalAgentTarget(config, unconfinedStatuses, {...route, constraints:{writeMode:'read-only', requiresWorkspaceSearch:true}}).agent, 'codex');
  assert.equal(selectLocalAgentTarget(config, statuses, {...route, constraints:{writeMode:'worktree',...requirements}}).agent,'agy');
  assert.throws(() => selectLocalAgentTarget(config, statuses, {...route, agent:'agy', approvalPolicy:'file-only',
    constraints:{writeMode:'workspace-write', requiresShell:true}}), /requiresShell/);
  assert.equal(selectLocalAgentTarget(config, statuses, {...route, constraints:{requiresShell:false}}).agent,'agy');
  assert.deepEqual(createLegacyAgyAdapter().manifest.workspaceOperations?.readOnly,
    process.platform === 'win32' ? [] : ['requiresDirectoryListing']);
});

test('preview, start and resume HTTP boundaries preserve declarations and reject invalid booleans', async () => {
  const flags = {requiresDirectoryListing:true, requiresWorkspaceSearch:true, requiresShell:false};
  const request = (body:object) => new Request('http://localhost/',{method:'POST',body:JSON.stringify(body)});
  for (const kind of ['start','preview'] as const) {
    let received;
    const route = workbenchRoute(kind, {[kind]:async (args:unknown) => {received=args; return {ok:false,refused:true,error:'fixture'};}});
    const body = kind === 'start' ? {...flags,prompt:'inspect'} : flags;
    assert.equal((await route.fetch(request(body))).status,200);
    assert.deepEqual(received,body);
    assert.equal((await route.fetch(request({...body,requiresShell:'true'}))).status,400);
  }
  const resume = localAgentResumeRoute({resume:async (runId,_prompt,options) => {
    assert.deepEqual(options?.constraints,flags);
    return {ok:true,runId,turn:2};
  }});
  assert.equal((await resume.fetch(request({runId:'id',prompt:'continue',...flags}))).status,200);
  assert.equal((await resume.fetch(request({runId:'id',prompt:'continue',requiresShell:1}))).status,400);
  assert.equal((await resume.fetch(request({runId:'id',prompt:'continue',constraints:flags}))).status,400);
});
