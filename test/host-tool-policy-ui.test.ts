import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { classifyShareableHostTool, type HostToolCatalogItem, type LocalAgentHostCapabilitiesConfig } from '../src/core/host-tool-policy.ts';
import { en, zh } from '../src/ui/settings-copy.ts';
import { makeT } from './native-ui-helpers.ts';
import { loadUiModule } from './fixtures/ui-bundle.ts';

const uiSourceBase = process.env.DTR_TEST_UI_SOURCE_URL ?? new URL('../src/ui/', import.meta.url).href;

test('HostCapabilitiesSection renders 2 universal presets, dynamic plugin/builtin/MCP cards, mnemon pre-selection, and zero phantom unloaded tools', async () => {
  const { HostCapabilitiesSection } = await loadUiModule(new URL('HostCapabilitiesSection.tsx', uiSourceBase).href);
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
      t: makeT(zh),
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
      t: makeT(en),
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
      t: makeT(zh),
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
