import { AgentIcon } from '../../design/AgentIcon.tsx';
import * as React from 'react';
import {
  GENERIC_ACP_TEMPLATES,
  MAX_CUSTOM_ACP_AGENTS,
  type GenericAcpAgentConfig,
  type GenericAcpMcpBridgeMode,
} from '../../../core/generic-acp.ts';
import type { LocalAgentEntryConfig, LocalAgentStatus } from '../../../core/local-agents.ts';
import { OctopusSelect } from '../../OctopusSelect.tsx';
import {
  ActionButton,
  Field,
  NoticeBanner,
  SectionHeader,
  StatusDot,
  Surface,
  useDesignSystem,
} from '../../design/primitives.tsx';

export interface GenericAcpPanelProps {
  locale: 'zh' | 'en';
  disabled?: boolean;
  agents: readonly GenericAcpAgentConfig[];
  entries: Record<string, LocalAgentEntryConfig>;
  statuses: readonly LocalAgentStatus[];
  onChange(nextAgents: GenericAcpAgentConfig[], nextEntries: Record<string, LocalAgentEntryConfig>): void;
}

function uniqueId(base: string, existing: ReadonlySet<string>): string {
  if (!existing.has(base)) return base;
  for (let i = 2; i <= 16; i++) {
    const candidate = `${base}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

export function GenericAcpPanel({
  locale,
  disabled = false,
  agents,
  entries,
  statuses,
  onChange,
}: GenericAcpPanelProps) {
  useDesignSystem();
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const statusById = React.useMemo(() => new Map(statuses.map(s => [s.id, s])), [statuses]);
  const existingIds = React.useMemo(() => new Set(agents.map(a => a.id)), [agents]);

  function addFromTemplate(templateId: string) {
    if (disabled || agents.length >= MAX_CUSTOM_ACP_AGENTS) return;
    const tpl = GENERIC_ACP_TEMPLATES.find(item => item.templateId === templateId);
    if (!tpl) return;
    const id = uniqueId(tpl.config.id, existingIds);
    const nextSpec: GenericAcpAgentConfig = {
      ...tpl.config,
      id,
      args: [...tpl.config.args],
      ...(tpl.config.envAllowlist ? { envAllowlist: [...tpl.config.envAllowlist] } : {}),
    };
    const nextAgents = [...agents, nextSpec];
    const nextEntries: Record<string, LocalAgentEntryConfig> = {
      ...entries,
      [id]: { enabled: true, autoParticipate: false, command: nextSpec.command },
    };
    onChange(nextAgents, nextEntries);
    setEditingId(id);
    setError(null);
  }

  function updateSpec(id: string, updater: (current: GenericAcpAgentConfig) => GenericAcpAgentConfig) {
    const nextAgents = agents.map(item => (item.id === id ? updater(item) : item));
    const updated = nextAgents.find(item => item.id === id);
    const nextEntries = { ...entries };
    if (updated && nextEntries[id]) {
      nextEntries[id] = { ...nextEntries[id]!, command: updated.command };
    }
    onChange(nextAgents, nextEntries);
  }

  function updateEntry(id: string, patch: Partial<LocalAgentEntryConfig>) {
    const current = entries[id] ?? { enabled: false };
    onChange([...agents], { ...entries, [id]: { ...current, ...patch } });
  }

  function removeAgent(id: string) {
    const nextAgents = agents.filter(item => item.id !== id);
    const nextEntries = { ...entries };
    delete nextEntries[id];
    onChange(nextAgents, nextEntries);
    if (editingId === id) setEditingId(null);
  }

  return (
    <div className="oct-ds-root">
      <SectionHeader
        title={t('通用 ACP 代理（开放协议）', 'Generic ACP Agents (Open Protocol)')}
        description={t(
          '通过标准 Zed ACP v1（JSON-RPC over stdio）接入任意本机编程 CLI，统一运行在 OS 沙箱与安全红线边界内。',
          'Connect any local CLI implementing standard ACP v1 (JSON-RPC over stdio) under the unified OS sandbox and security boundaries.',
        )}
      />

      {error ? <NoticeBanner tone="danger">{error}</NoticeBanner> : null}

      {/* One-click templates */}
      <Surface>
        <div className="oct-ds-row">
          <span className="oct-ds-label">{t('从一键模板添加', 'Add from preset template')}</span>
          <span className="oct-ds-hint oct-ds-num">
            {agents.length} / {MAX_CUSTOM_ACP_AGENTS}
          </span>
        </div>
        <div className="oct-ds-inline">
          {GENERIC_ACP_TEMPLATES.map(tpl => (
            <ActionButton
              key={tpl.templateId}
              size="sm"
              disabled={disabled || agents.length >= MAX_CUSTOM_ACP_AGENTS}
              title={zh ? tpl.descriptionZh : tpl.descriptionEn}
              onClick={() => addFromTemplate(tpl.templateId)}
            >
              + {tpl.name}
            </ActionButton>
          ))}
        </div>
      </Surface>

      {agents.length === 0 ? (
        <Surface flat>
          <div className="oct-ds-hint">
            {t(
              '尚未添加通用 ACP 代理。点击上方模板即可快速填入 Gemini CLI、Goose 或自定义 ACP 命令，保存后自动生效。',
              'No generic ACP agents configured yet. Pick a template above for Gemini CLI, Goose, or any custom ACP CLI, then save.',
            )}
          </div>
        </Surface>
      ) : (
        <div className="oct-ds-stack" style={{ gap: 12 }}>
          {agents.map(spec => {
            const entry = entries[spec.id] ?? { enabled: false };
            const status = statusById.get(spec.id);
            const isEditing = editingId === spec.id;
            const tone = !entry.enabled
              ? 'neutral'
              : status?.available
                ? 'ok'
                : status?.error
                  ? 'danger'
                  : 'warn';

            return (
              <Surface key={spec.id}>
                <div className="oct-ds-row">
                  <div className="oct-ds-inline">
                    <StatusDot tone={tone} />
                    <AgentIcon id={spec.id}/><strong>{spec.label}</strong>
                    <span className="oct-ds-hint oct-ds-mono">{spec.id}</span>
                    {status?.version ? <span className="oct-ds-hint oct-ds-mono">v{status.version}</span> : null}
                  </div>
                  <div className="oct-ds-inline">
                    <label className="oct-ds-inline" style={{ cursor: disabled ? 'default' : 'pointer' }}>
                      <input
                        type="checkbox"
                        disabled={disabled}
                        checked={entry.enabled}
                        onChange={e => updateEntry(spec.id, { enabled: e.target.checked })}
                      />
                      <span className="oct-ds-hint">{t('启用', 'Enabled')}</span>
                    </label>
                    <label className="oct-ds-inline" style={{ cursor: disabled ? 'default' : 'pointer' }}>
                      <input
                        type="checkbox"
                        disabled={disabled || !entry.enabled}
                        checked={entry.autoParticipate === true}
                        onChange={e => updateEntry(spec.id, { autoParticipate: e.target.checked })}
                      />
                      <span className="oct-ds-hint">{t('自动路由', 'Auto route')}</span>
                    </label>
                    <ActionButton size="sm" onClick={() => setEditingId(isEditing ? null : spec.id)}>
                      {isEditing ? t('收起', 'Collapse') : t('编辑', 'Edit')}
                    </ActionButton>
                    <ActionButton size="sm" tone="danger" disabled={disabled} onClick={() => removeAgent(spec.id)}>
                      {t('移除', 'Remove')}
                    </ActionButton>
                  </div>
                </div>

                <div className="oct-ds-hint oct-ds-mono">
                  $ {spec.command}{spec.args.length ? ` ${spec.args.join(' ')}` : ''}
                  {status?.models.length ? ` · ${status.models.length} ${t('个模型', 'models')}` : ''}
                  {status?.verifiedMcpBridge === 'http' ? ' · MCP HTTP' : ''}
                </div>

                {status?.error ? (
                  <div className="oct-ds-hint" style={{ color: 'var(--oct-danger)' }}>{status.error}</div>
                ) : null}

                {isEditing ? (
                  <div className="oct-ds-grid" style={{ paddingTop: 6 }}>
                    <Field label={t('显示名称', 'Display label')}>
                      <input
                        className="oct-ds-input"
                        disabled={disabled}
                        value={spec.label}
                        onChange={e => updateSpec(spec.id, cur => ({ ...cur, label: e.target.value }))}
                      />
                    </Field>
                    <Field label={t('可执行命令 / 路径', 'Executable command / path')}>
                      <input
                        className="oct-ds-input oct-ds-mono"
                        disabled={disabled}
                        value={spec.command}
                        onChange={e => updateSpec(spec.id, cur => ({ ...cur, command: e.target.value }))}
                      />
                    </Field>
                    <Field label={t('启动参数（空格分隔）', 'ACP launch args (space-separated)')}>
                      <input
                        className="oct-ds-input oct-ds-mono"
                        disabled={disabled}
                        value={spec.args.join(' ')}
                        onChange={e => updateSpec(spec.id, cur => ({ ...cur, args: e.target.value.trim() ? e.target.value.trim().split(/\s+/) : [] }))}
                      />
                    </Field>
                    <Field label={t('回退默认模型（可选）', 'Fallback default model (optional)')}>
                      <input
                        className="oct-ds-input oct-ds-mono"
                        disabled={disabled}
                        value={spec.defaultModel ?? ''}
                        placeholder="default"
                        onChange={e => updateSpec(spec.id, cur => {
                          const next = { ...cur };
                          const v = e.target.value.trim();
                          if (v) next.defaultModel = v; else delete next.defaultModel;
                          return next;
                        })}
                      />
                    </Field>
                    <Field label={t('最低版本（semver，可选）', 'Minimum semver (optional)')}>
                      <input
                        className="oct-ds-input oct-ds-mono"
                        disabled={disabled}
                        value={spec.minimumVersion ?? ''}
                        placeholder="1.0.0"
                        onChange={e => updateSpec(spec.id, cur => {
                          const next = { ...cur };
                          const v = e.target.value.trim();
                          if (v) next.minimumVersion = v; else delete next.minimumVersion;
                          return next;
                        })}
                      />
                    </Field>
                    <Field label={t('HTTP MCP 工具桥', 'HTTP MCP tool bridge')}>
                      <OctopusSelect
                        disabled={disabled}
                        value={spec.mcpBridge ?? 'http'}
                        onChange={val => updateSpec(spec.id, cur => ({ ...cur, mcpBridge: val as GenericAcpMcpBridgeMode }))}
                        options={[
                          { value: 'http', label: t('按对端能力启用 HTTP MCP', 'Enable when peer supports HTTP MCP') },
                          { value: 'none', label: t('禁用 MCP 桥接', 'Disable MCP bridge') },
                        ]}
                      />
                    </Field>
                    <Field
                      label={t('环境变量透传白名单（逗号分隔）', 'Env allowlist (comma-separated)')}
                      hint={t('仅透传显式列出的变量名，保护宿主凭据安全。', 'Only explicitly listed variable names are forwarded to the confined child.')}
                    >
                      <input
                        className="oct-ds-input oct-ds-mono"
                        disabled={disabled}
                        value={(spec.envAllowlist ?? []).join(', ')}
                        placeholder="GEMINI_API_KEY, GOOGLE_API_KEY"
                        onChange={e => {
                          const list = e.target.value
                            .split(',')
                            .map(s => s.trim())
                            .filter(Boolean);
                          updateSpec(spec.id, cur => {
                            const next = { ...cur };
                            if (list.length) next.envAllowlist = list; else delete next.envAllowlist;
                            return next;
                          });
                        }}
                      />
                    </Field>
                  </div>
                ) : null}
              </Surface>
            );
          })}
        </div>
      )}
    </div>
  );
}
