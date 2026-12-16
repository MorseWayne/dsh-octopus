import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import { GENERIC_ACP_TEMPLATES, type GenericAcpAgentConfig } from '../src/core/generic-acp.ts';
import { createDefaultLocalAgentsConfig, type LocalAgentEntryConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import {
  routingConfigToDraft,
  routingDraftIssue,
  routingDraftToConfig,
} from '../src/ui/routing-editor.ts';
import { createNativeUiLoader } from './native-ui-helpers.ts';

const loadNativeUiModule = createNativeUiLoader();

test('GenericAcpPanel renders open-source presets (Gemini CLI, Goose, Custom ACP CLI) without Claude Code and supports add/remove', async () => {
  const mod = await loadNativeUiModule('src/ui/features/agents/GenericAcpPanel.tsx');
  const GenericAcpPanel = mod.exports.GenericAcpPanel as React.ComponentType<Record<string, unknown>>;

  let latestAgents: GenericAcpAgentConfig[] = [];
  let latestEntries: Record<string, LocalAgentEntryConfig> = {};

  const emptyHtml = mod.render(React.createElement(GenericAcpPanel, {
    locale: 'zh',
    agents: [],
    entries: {},
    statuses: [],
    onChange: (nextAgents: GenericAcpAgentConfig[], nextEntries: Record<string, LocalAgentEntryConfig>) => {
      latestAgents = nextAgents;
      latestEntries = nextEntries;
    },
  }));

  assert.match(emptyHtml, /通用 ACP 代理/);
  assert.match(emptyHtml, /\+ Gemini CLI/);
  assert.match(emptyHtml, /\+ Goose/);
  assert.match(emptyHtml, /\+ Custom ACP CLI/);
  assert.doesNotMatch(emptyHtml, /claude/i, 'Claude Code must not be included in Generic ACP presets');

  const textOf = (children: unknown): string =>
    typeof children === 'string' || typeof children === 'number'
      ? String(children)
      : Array.isArray(children)
        ? children.map(textOf).join('')
        : '';

  // Click "+ Gemini CLI" template button -> adds agent + enabled entry
  const geminiBtn = mod.controls.find(c => c.tag === 'button' && textOf(c.props.children).includes('Gemini CLI'));
  assert.ok(geminiBtn, 'Gemini CLI preset button should exist');
  (geminiBtn.props.onClick as () => void)();
  assert.equal(latestAgents.length, 1);
  assert.equal(latestAgents[0]!.id, 'gemini-cli');
  assert.equal(latestAgents[0]!.command, 'gemini');
  assert.equal(latestEntries['gemini-cli']?.enabled, true);
  assert.equal(latestEntries['gemini-cli']?.autoParticipate, false);

  // Render with the configured agent and status
  const populatedHtml = mod.render(React.createElement(GenericAcpPanel, {
    locale: 'en',
    agents: latestAgents,
    entries: latestEntries,
    statuses: [{
      id: 'gemini-cli',
      label: 'Gemini CLI',
      enabled: true,
      available: true,
      version: '0.2.1',
      models: [{ value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      verifiedMcpBridge: 'http',
      probedAt: 1000,
    }],
    onChange: (nextAgents: GenericAcpAgentConfig[], nextEntries: Record<string, LocalAgentEntryConfig>) => {
      latestAgents = nextAgents;
      latestEntries = nextEntries;
    },
  }));
  assert.match(populatedHtml, /Gemini CLI/);
  assert.match(populatedHtml, /gemini-cli/);
  assert.match(populatedHtml, /v0\.2\.1/);
  assert.match(populatedHtml, /MCP HTTP/);

  // Click Remove button -> removes both spec and entry
  const removeBtn = mod.controls.find(c => c.tag === 'button' && textOf(c.props.children).trim() === 'Remove');
  assert.ok(removeBtn, 'Remove button should exist');
  (removeBtn.props.onClick as () => void)();
  assert.equal(latestAgents.length, 0);
  assert.equal(latestEntries['gemini-cli'], undefined);
});

test('routing-editor validates and round-trips customAcpAgents cleanly', () => {
  const geminiSpec = GENERIC_ACP_TEMPLATES.find(t => t.templateId === 'gemini-cli')!.config;
  const base = createDefaultRoutingConfig();
  const localAgents = createDefaultLocalAgentsConfig();
  localAgents.customAcpAgents = [geminiSpec];
  localAgents.agents[geminiSpec.id] = { enabled: true, autoParticipate: false, command: geminiSpec.command };

  const draft = routingConfigToDraft({ ...base, localAgents });
  assert.equal(draft.localAgents?.customAcpAgents?.length, 1);
  assert.equal(draft.localAgents?.customAcpAgents?.[0]?.id, 'gemini-cli');
  assert.equal(routingDraftIssue(draft), undefined);

  const persisted = routingDraftToConfig(draft);
  assert.equal(persisted.localAgents?.customAcpAgents?.length, 1);
  assert.equal(persisted.localAgents?.customAcpAgents?.[0]?.command, 'gemini');

  // Invalid custom agent id (reserved built-in id) must be rejected by routingDraftIssue
  const badDraft = structuredClone(draft);
  badDraft.localAgents!.customAcpAgents = [{ ...geminiSpec, id: 'codex' }];
  const issue = routingDraftIssue(badDraft);
  assert.ok(issue, 'Reserved built-in ID in customAcpAgents must fail validation');
  assert.equal(issue.field, 'localAgents');
  assert.equal(issue.reason, 'structure');
});
