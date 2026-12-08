import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
  type HostToolCatalogItem,
  type LocalAgentHostCapabilitiesConfig,
} from '../src/core/host-tool-policy.ts';
import { fetchHostTools } from '../src/ui/host-tools-client.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';

function makeTranslator(dict: Record<string, string>): Translate {
  return (key, params) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

const uiSourceBase = process.env.DTR_TEST_UI_SOURCE_URL ?? new URL('../src/ui/', import.meta.url).href;

async function loadHostCapabilitiesSection(): Promise<
  (props: {
    config: LocalAgentHostCapabilitiesConfig | undefined;
    onChange: (next: LocalAgentHostCapabilitiesConfig) => void;
    disabled: boolean;
    t: Translate;
    locale?: 'en' | 'zh';
    initialCatalog?: readonly HostToolCatalogItem[];
  }) => React.ReactNode
> {
  const entry = fileURLToPath(new URL('HostCapabilitiesSection.tsx', uiSourceBase));
  const bundled = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
  });
  const code = bundled.outputFiles[0]!.text;
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function('require', 'module', 'exports', code);
  fn(req, mod, mod.exports);
  return mod.exports.HostCapabilitiesSection as ReturnType<typeof loadHostCapabilitiesSection> extends Promise<infer T> ? T : never;
}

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
    'web_search', 'present', 'office_render', 'office_convert', 'office_recalculate', 'office_export',
    'get_goal', 'create_goal', 'update_goal', 'team_task_list', 'team_task_get',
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
  const blocked = ['subagent', 'ask_user_question', 'run_code', 'exit_plan_mode', 'team_task_update', 'ops_remove',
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
  assert.deepEqual(calls, ['https://host/dsh/api/team-router/local-agents/host-tools', 'https://host/api/team-router/local-agents/host-tools']);
  for (const baseURI of ['https://other/dsh/', 'https://user@host/dsh/']) {
    assert.equal((await fetchHostTools({ environment: { ...environment, baseURI } })).ok, false);
  }
  assert.equal(calls.length, 2);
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

test('HostCapabilitiesSection renders 2 universal presets, dynamic plugin/builtin/MCP cards, mnemon pre-selection, and zero phantom unloaded tools', async () => {
  const HostCapabilitiesSection = await loadHostCapabilitiesSection();
  const initialCatalog: HostToolCatalogItem[] = [
    classifyShareableHostTool('skill', 'Read skills')!,
    classifyShareableHostTool('web_fetch', 'Fetch URL')!,
    classifyShareableHostTool('read_image', 'Inspect image')!,
    classifyShareableHostTool('web_search', 'Search the internet')!,
    classifyShareableHostTool('present', 'Present deliverables')!,
    classifyShareableHostTool('mnemon_recall', 'Recall memory', {
      kind: 'plugin',
      packageName: 'dsh-mnemon',
      groupDescriptions: { en: 'Long-term memory store.', zh: 'DSH 长期记忆与文档库插件。' },
    })!,
    classifyShareableHostTool('mnemon_status', 'Check memory status', {
      kind: 'plugin',
      packageName: 'dsh-mnemon',
      groupDescriptions: { en: 'Long-term memory store.', zh: 'DSH 长期记忆与文档库插件。' },
    })!,
    classifyShareableHostTool('ops_read_pdf', 'Read PDF files', {
      kind: 'plugin',
      packageName: 'billion-context',
      groupDescriptions: { en: 'Read large documents.', zh: '读取超长文档与表格。' },
    })!,
    classifyShareableHostTool('feishu_doc_read', 'Read Feishu doc', {
      kind: 'plugin',
      packageName: '@deepseek-ai/dsh-feishu',
      groupTitles: { en: 'Feishu', zh: '飞书' },
      groupDescriptions: { en: 'Feishu docs & messages.', zh: '飞书文档与消息连接器。' },
    })!,
    classifyShareableHostTool('mcp__github__get_issue', 'Read GitHub issue')!,
    classifyShareableHostTool('mcp__github__list_prs', 'List pull requests')!,
  ];

  const cfg: LocalAgentHostCapabilitiesConfig = {
    enabled: true,
    mnemonReadOnly: true,
    skills: true,
    readOnlyHelpers: false,
    allowedTools: ['mcp__github__get_issue', 'legacy_unloaded_tool'],
    allowWhitelistInReadOnly: true,
  };

  const zhHtml = renderToStaticMarkup(
    React.createElement(HostCapabilitiesSection, {
      config: cfg,
      onChange: () => {},
      disabled: false,
      t: makeTranslator(zh),
      locale: 'zh',
      initialCatalog,
    }),
  );

  // 2 universal presets in a 2-column grid (no hardcoded Mnemon preset card at top).
  assert.match(zhHtml, /class="dtr-local-priority-grid"/);
  assert.match(zhHtml, /常用基础能力（DSH 本体自带，默认开启）/);
  assert.match(zhHtml, /DSH 技能库（Skills）/);
  assert.match(zhHtml, /DSH 自带网页与图片查阅/);
  assert.doesNotMatch(zhHtml, /DSH 记忆库（只读）/);

  // Effective selected count = 2 live mnemonReadOnly + 2 explicit allowedTools = 4
  assert.match(zhHtml, /默认 1 组 · 额外 4 项/);
  assert.match(zhHtml, /按插件与 MCP 服务共享工具/);
  assert.match(zhHtml, /已选 4 \/ 128/);

  // Dynamic cards: dsh:builtin, plugin:dsh-mnemon (2/2 pre-checked), plugin:billion-context, plugin:@deepseek-ai/dsh-feishu, mcp:github (1/2)
  assert.match(zhHtml, /DSH 内置扩展工具/);
  assert.match(zhHtml, /DSH 内置/);
  assert.match(zhHtml, /飞书 \(@deepseek-ai\/dsh-feishu\)/);
  assert.match(zhHtml, /飞书文档与消息连接器/);
  assert.match(zhHtml, /billion-context/);
  assert.match(zhHtml, /dsh-mnemon/);
  assert.match(zhHtml, /已选 2 \/ 2/);
  assert.match(zhHtml, /MCP 服务 · github/);
  assert.match(zhHtml, /已选 1 \/ 2/);
  assert.match(zhHtml, /已保存（当前未加载）/);
  assert.match(zhHtml, /legacy_unloaded_tool/);
  // Collapsed plugin/MCP groups keep tool rows lazy
  assert.doesNotMatch(zhHtml, /mcp__github__list_prs/);
  assert.doesNotMatch(zhHtml, /ops_read_pdf/);

  // English SSR rendering
  const enHtml = renderToStaticMarkup(
    React.createElement(HostCapabilitiesSection, {
      config: { ...cfg, enabled: false },
      onChange: () => {},
      disabled: false,
      t: makeTranslator(en),
      locale: 'en',
      initialCatalog,
    }),
  );
  assert.match(enHtml, /DSH capabilities shared with local agents/);
  assert.match(enHtml, />Off</);
  assert.match(enHtml, /Built-in web &amp; image readers/);
  assert.match(enHtml, /Tools by installed plugin &amp; MCP server/);
  assert.match(enHtml, /4 \/ 128 selected/);
  assert.match(enHtml, /DSH built-in extension tools/);
  assert.match(enHtml, /Feishu \(@deepseek-ai\/dsh-feishu\)/);
  assert.match(enHtml, /MCP server · github/);
  assert.match(enHtml, /Saved \(currently unloaded\)/);

  // When dsh-mnemon is NOT installed in the catalog, mnemonReadOnly: true must NOT produce phantom saved_unloaded tools!
  const noMnemonCatalog = initialCatalog.filter(item => item.packageName !== 'dsh-mnemon');
  const noMnemonHtml = renderToStaticMarkup(
    React.createElement(HostCapabilitiesSection, {
      config: {
        enabled: true,
        mnemonReadOnly: true,
        skills: true,
        readOnlyHelpers: true,
        allowedTools: [],
        allowWhitelistInReadOnly: true,
      },
      onChange: () => {},
      disabled: false,
      t: makeTranslator(zh),
      locale: 'zh',
      initialCatalog: noMnemonCatalog,
    }),
  );
  assert.doesNotMatch(noMnemonHtml, /dsh-mnemon/);
  assert.doesNotMatch(noMnemonHtml, /mnemon_recall/);
  assert.doesNotMatch(noMnemonHtml, /已保存（当前未加载）/);
  assert.match(noMnemonHtml, /已选 0 \/ 128/);
});

test('CSS regression: host tool groups use natural flex flow without inner scrollbox or overflow clipping', () => {
  const styles = readFileSync(fileURLToPath(new URL('settings-styles.tsx', uiSourceBase)), 'utf8');
  const extractRule = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(styles);
    assert.ok(match, `Missing CSS rule for ${selector}`);
    return match[1]!;
  };

  const groupsRule = extractRule('.dtr-host-groups');
  assert.match(groupsRule, /display:\s*flex/);
  assert.match(groupsRule, /flex-direction:\s*column/);
  assert.doesNotMatch(groupsRule, /max-block-size/);
  assert.doesNotMatch(groupsRule, /overflow-y\s*:/);
  assert.doesNotMatch(groupsRule, /overflow-x\s*:/);
  assert.doesNotMatch(groupsRule, /scrollbar-gutter/);

  for (const selector of ['.dtr-host-card', '.dtr-host-group-card', '.dtr-host-group-tools']) {
    const rule = extractRule(selector);
    assert.doesNotMatch(rule, /overflow\s*:\s*hidden/, `${selector} must not set overflow: hidden`);
  }
  assert.match(extractRule('.dtr-host-group-card'), /display:\s*flex/);
  assert.match(extractRule('.dtr-host-group-tools'), /display:\s*flex/);
  assert.match(extractRule('.dtr-host-description'), /overflow:\s*hidden/);
});
