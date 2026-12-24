import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyShareableHostTool,
  createDefaultHostCapabilitiesConfig,
  effectiveHostCapabilitiesConfig,
  isHostToolGroupId,
  isMnemonReadOnlyTool,
  isPresetHostTool,
  isUnshareableHostTool,
  MNEMON_BLOCKED_WRITE_TOOLS,
  MNEMON_READ_ONLY_TOOLS,
  READ_ONLY_HELPER_TOOLS,
  resolvePermittedBridgeToolNames,
  SKILL_BRIDGE_TOOLS,
} from '../src/core/host-tool-policy.ts';
import { fetchHostTools } from '../src/ui/host-tools-client.ts';

test('classifies universal 2 presets, dsh:builtin, plugin origins, mnemon fallback, MCP and other plugins', () => {
  assert.deepEqual(SKILL_BRIDGE_TOOLS, ['skill']);
  assert.deepEqual(READ_ONLY_HELPER_TOOLS, ['web_fetch', 'read_image']);

  for (const [preset, names] of [
    ['skills', SKILL_BRIDGE_TOOLS],
    ['readOnlyHelpers', READ_ONLY_HELPER_TOOLS],
  ] as const) {
    for (const name of names) {
      assert.equal(isPresetHostTool(name), true);
      assert.deepEqual(classifyShareableHostTool(name, 'Info'), {
        name,
        description: 'Info',
        sourceKind: 'dsh-builtin',
        groupId: `preset:${preset}`,
        groupLabel: 'DSH Built-in',
        preset,
        readOnlySafe: true,
      });
    }
  }

  // Plugin reader tools must NOT be locked into universal presets.
  for (const name of ['timeline_read', 'ops_read_pdf', 'ops_read_docx', 'ops_read_table']) {
    assert.equal(isPresetHostTool(name), false);
  }

  // Mnemon read-only tools cluster under plugin:dsh-mnemon with defaultRecommended: true (not preset).
  for (const name of MNEMON_READ_ONLY_TOOLS) {
    assert.equal(isPresetHostTool(name), false);
    assert.equal(isMnemonReadOnlyTool(name), true);
    assert.deepEqual(classifyShareableHostTool(name, 'Memory lookup'), {
      name,
      description: 'Memory lookup',
      sourceKind: 'plugin',
      packageName: 'dsh-mnemon',
      groupId: 'plugin:dsh-mnemon',
      groupLabel: 'dsh-mnemon',
      defaultRecommended: true,
      readOnlySafe: true,
    });
  }

  // Known core built-ins fall back to dsh:builtin when origin is omitted.
  for (const name of [
    'web_search', 'present',
    'document_render', 'document_convert', 'document_recalculate',
    'office_render', 'office_convert', 'office_recalculate', 'office_export',
    'get_goal', 'create_goal', 'update_goal',
    'schedule_create', 'schedule_list', 'plugin_manager', 'cordis_inspect',
  ]) {
    assert.deepEqual(classifyShareableHostTool(name, 'Built-in'), {
      name,
      description: 'Built-in',
      sourceKind: 'dsh-builtin',
      groupId: 'dsh:builtin',
      groupLabel: 'DSH Built-in',
    });
  }

  // Explicit plugin origin metadata carries packageName, localized titles & descriptions.
  assert.deepEqual(
    classifyShareableHostTool('timeline_read', 'Inspect timeline', {
      kind: 'plugin',
      packageName: '@deepseek-ai/dsh-timeline',
      groupTitles: { en: 'Timeline', zh: '时间线' },
      groupDescriptions: { en: 'Track team timelines.', zh: '追踪团队任务时间线。' },
    }),
    {
      name: 'timeline_read',
      description: 'Inspect timeline',
      sourceKind: 'plugin',
      packageName: '@deepseek-ai/dsh-timeline',
      groupId: 'plugin:@deepseek-ai/dsh-timeline',
      groupLabel: 'Timeline',
      groupTitles: { en: 'Timeline', zh: '时间线' },
      groupDescriptions: { en: 'Track team timelines.', zh: '追踪团队任务时间线。' },
    },
  );

  for (const [name, serverName] of [
    ['mcp__my_server__get_item', 'my_server'],
    ['mcp_docs_get_item', 'docs'],
  ] as const) {
    assert.deepEqual(classifyShareableHostTool(name), {
      name,
      description: '',
      sourceKind: 'mcp',
      groupId: `mcp:${serverName}`,
      groupLabel: 'MCP: ' + serverName,
      serverName,
    });
  }

  assert.deepEqual(classifyShareableHostTool('plug.search'), {
    name: 'plug.search',
    description: '',
    sourceKind: 'plugin',
    groupId: 'other_plugins',
    groupLabel: 'Other Extension Tools',
  });

  for (const id of ['preset:skills', 'preset:readOnlyHelpers', 'dsh:builtin', 'plugin:dsh-mnemon', 'mcp:github', 'other_plugins']) {
    assert.equal(isHostToolGroupId(id), true, id);
  }
  for (const bad of ['', 'preset:mnemonReadOnly', 'plugin:', 'mcp:', 'web_search', 42]) {
    assert.equal(isHostToolGroupId(bad), false, String(bad));
  }
});

test('intersects permits with availability, honors mnemonReadOnly default and per-tool fallback, and blocks denied tools', () => {
  const blocked = ['team_task_list', 'team_task_get', 'subagent_codex', 'change_host', 'subagent', 'ask_user_question', 'run_code', 'exit_plan_mode', 'team_task_update', 'ops_remove',
    'ops_discover_tools', 'bash', 'create_worktree', 'terminal_run', 'user_terminal_read', ...MNEMON_BLOCKED_WRITE_TOOLS];
  const invalid = ['space tool', 'bad/tool', '', 'a'.repeat(129)];
  for (const name of blocked) assert.ok(isUnshareableHostTool(name), name);
  for (const name of [...blocked, ...invalid]) assert.equal(classifyShareableHostTool(name), undefined, name);
  const available = new Set(['mnemon_related', 'mnemon_status', 'skill', 'web_fetch', 'mcp_docs_search', ...blocked, ...invalid]);
  const cfg = effectiveHostCapabilitiesConfig();
  assert.deepEqual(resolvePermittedBridgeToolNames(available, undefined, true), new Set(['mnemon_related', 'mnemon_status', 'skill', 'web_fetch']));
  cfg.allowedTools.push('mcp_docs_search', 'missing', ...blocked, ...invalid);
  cfg.readOnlyHelpers = false;
  assert.deepEqual(createDefaultHostCapabilitiesConfig().allowedTools, []);
  for (const readOnly of [true, false]) {
    assert.deepEqual(
      resolvePermittedBridgeToolNames(available, cfg, readOnly),
      new Set(['mnemon_related', 'mnemon_status', 'skill', 'mcp_docs_search']),
    );
    assert.deepEqual(resolvePermittedBridgeToolNames(available, { ...cfg, enabled: false }, readOnly), new Set());
  }
  // When mnemonReadOnly is false, individual mnemon read-only tools in allowedTools are still permitted.
  assert.deepEqual(
    resolvePermittedBridgeToolNames(available, {
      ...cfg,
      mnemonReadOnly: false,
      skills: false,
      allowedTools: ['mnemon_related'],
      allowWhitelistInReadOnly: true,
    }, true),
    new Set(['mnemon_related']),
  );
  cfg.allowWhitelistInReadOnly = false;
  cfg.skills = false;
  cfg.mnemonReadOnly = false;
  assert.deepEqual(resolvePermittedBridgeToolNames(available, cfg, true), new Set());
  assert.deepEqual(resolvePermittedBridgeToolNames(available, cfg, false), new Set(['mcp_docs_search']));
});

test('catalog uses the DSH base path, validates plugin metadata, and retries a 404 once at same-origin root', async () => {
  const calls: string[] = [];
  const item = classifyShareableHostTool('ops_read_pdf', 'Read PDF', {
    kind: 'plugin',
    packageName: 'billion-context',
    groupTitles: { en: 'Billion Context', zh: '十亿上下文' },
    groupDescriptions: { en: 'Large document helpers', zh: '超长文档读取工具' },
  })!;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.method, 'GET');
    return calls.length === 1 ? new Response(null, { status: 404 }) : Response.json({ tools: [item, item] });
  };
  const environment = { pageOrigin: 'https://host', baseURI: 'https://host/dsh/', fetch };
  assert.deepEqual(await fetchHostTools({ environment }), { ok: true, tools: [item] });
  assert.deepEqual(calls, ['https://host/dsh/api/octopus/host-tools', 'https://host/api/octopus/host-tools']);
  for (const baseURI of ['https://other/dsh/', 'https://user@host/dsh/']) {
    assert.equal((await fetchHostTools({ environment: { ...environment, baseURI } })).ok, false);
  }
  assert.equal(calls.length, 2);
  calls.length = 0;
  await fetchHostTools({ environment, resolveOrigins: true });
  assert.deepEqual(calls, ['https://host/dsh/api/octopus/host-tools?origins=1', 'https://host/api/octopus/host-tools?origins=1']);
});

test('catalog failure returns an error value usable by the settings editor', async () => {
  const environment = { pageOrigin: 'https://host', baseURI: 'https://host/' };
  for (const fetch of [
    async () => new Response(null, { status: 503 }),
    async () => new Response('<html>login</html>'),
    async () => Response.json({ tools: [null] }),
    async () => { throw new Error('disconnected'); },
  ]) {
    const result = await fetchHostTools({ environment: { ...environment, fetch } });
    assert.ok(!result.ok && result.error);
  }
});
