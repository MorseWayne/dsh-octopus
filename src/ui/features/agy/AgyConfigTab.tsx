import * as React from 'react';
import { equalModelAccountRouting } from '../../../core/agy-account-routing.ts';
import { effortLabel } from '../../../core/agy-effort.ts';
import type {
  AccountRouteFallback,
  GeoFenceMode,
  ModelAccountRoutingConfig,
  ModelFamily,
  PersistedConfigPatch,
  StatusSnapshot,
} from '../../../core/agy-types.ts';
import { OctopusSelect } from '../../OctopusSelect.tsx';
import {
  ActionButton,
  Field,
  NoticeBanner,
  SectionHeader,
  Surface,
  formatCompactTokens,
  formatShortTime,
  type Tone,
} from '../../design/primitives.tsx';
import { sessionAccountLabel } from '../../store/agy/account-display.ts';
import { postJson, resetSessions, saveModelAccountRouting } from '../../store/agy/panel-actions.ts';

const MODEL_FAMILIES: readonly ModelFamily[] = ['gemini-pro', 'gemini-flash', 'claude', 'gpt', 'other'];

export interface AgyConfigTabProps {
  status: StatusSnapshot | null;
  locale: 'zh' | 'en';
  focusBin?: boolean | undefined;
  guardUnsavedNavigation?: boolean | undefined;
  onStatusUpdate(next: StatusSnapshot): void;
  onDirtyChange(dirty: boolean): void;
  onOpenDelegationSharedTools?: (() => void) | undefined;
}

export function AgyConfigTab({
  status,
  locale,
  focusBin,
  guardUnsavedNavigation = true,
  onStatusUpdate,
  onDirtyChange,
  onOpenDelegationSharedTools,
}: AgyConfigTabProps) {
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const cfg = status?.config;

  const [mcpBridge, setMcpBridge] = React.useState(cfg?.mcpBridge ?? false);
  const [quotaAware, setQuotaAware] = React.useState(cfg?.quotaAwareScheduling ?? false);
  const [agyBin, setAgyBin] = React.useState(cfg?.agyBin ?? '');
  const [defaultModel, setDefaultModel] = React.useState(cfg?.defaultModel ?? '');
  const [defaultEffort, setDefaultEffort] = React.useState(cfg?.defaultEffort ?? '');
  const [geoFenceMode, setGeoFenceMode] = React.useState<GeoFenceMode>(cfg?.geoFenceMode ?? 'block');
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState<{ tone: Tone; text: string } | null>(null);
  const [unsavedJumpWarn, setUnsavedJumpWarn] = React.useState(false);
  const binInputRef = React.useRef<HTMLInputElement | null>(null);
  const cfgKey = cfg
    ? `${cfg.mcpBridge}|${cfg.quotaAwareScheduling ?? false}|${cfg.agyBin ?? ''}|${cfg.defaultModel ?? ''}|${cfg.defaultEffort ?? ''}|${cfg.geoFenceMode ?? 'block'}`
    : '';
  const lastCfgKeyRef = React.useRef(cfgKey);

  React.useEffect(() => {
    if (!cfg || cfgKey === lastCfgKeyRef.current) return;
    lastCfgKeyRef.current = cfgKey;
    setMcpBridge(cfg.mcpBridge);
    setQuotaAware(cfg.quotaAwareScheduling ?? false);
    setAgyBin(cfg.agyBin ?? '');
    setDefaultModel(cfg.defaultModel ?? '');
    setDefaultEffort(cfg.defaultEffort ?? '');
    setGeoFenceMode(cfg.geoFenceMode ?? 'block');
  }, [cfgKey]);

  React.useEffect(() => {
    if (focusBin) binInputRef.current?.focus({ preventScroll: true });
  }, [focusBin]);

  const isDirty = Boolean(
    cfg &&
      (mcpBridge !== cfg.mcpBridge ||
        quotaAware !== (cfg.quotaAwareScheduling ?? false) ||
        agyBin.trim() !== (cfg.agyBin ?? '') ||
        defaultModel.trim() !== (cfg.defaultModel ?? '') ||
        defaultEffort.trim() !== (cfg.defaultEffort ?? '') ||
        geoFenceMode !== (cfg.geoFenceMode ?? 'block')),
  );

  React.useEffect(() => {
    onDirtyChange(isDirty);
    if (!isDirty) setUnsavedJumpWarn(false);
  }, [isDirty, onDirtyChange]);

  function handleDiscard() {
    if (!cfg) return;
    setMcpBridge(cfg.mcpBridge);
    setQuotaAware(cfg.quotaAwareScheduling ?? false);
    setAgyBin(cfg.agyBin ?? '');
    setDefaultModel(cfg.defaultModel ?? '');
    setDefaultEffort(cfg.defaultEffort ?? '');
    setGeoFenceMode(cfg.geoFenceMode ?? 'block');
    setUnsavedJumpWarn(false);
  }

  function handleOpenSharedTools() {
    if (!onOpenDelegationSharedTools) return;
    if (guardUnsavedNavigation && isDirty) {
      setUnsavedJumpWarn(true);
      return;
    }
    setUnsavedJumpWarn(false);
    onOpenDelegationSharedTools();
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setNotice(null);
    const patch: PersistedConfigPatch = {
      mcpBridge,
      quotaAwareScheduling: quotaAware,
      agyBin: agyBin.trim(),
      defaultModel: defaultModel.trim(),
      defaultEffort: defaultEffort.trim(),
      geoFenceMode,
    };
    const res = await postJson('/plugins/agy-acp/config', patch as Record<string, unknown>);
    setBusy(false);
    if (res.status) onStatusUpdate(res.status);
    setNotice({
      tone: res.ok ? 'ok' : 'danger',
      text: res.ok ? t('引擎与桥接配置已保存', 'Engine & bridge settings saved') : (res.error ?? t('保存失败', 'Failed to save')),
    });
  }

  async function handleRefreshModels() {
    setBusy(true);
    setNotice(null);
    const res = await postJson('/plugins/agy-acp/refresh-models', {});
    setBusy(false);
    if (res.status) onStatusUpdate(res.status);
    setNotice({
      tone: res.ok ? 'ok' : 'danger',
      text: res.ok ? t('模型目录已刷新', 'Model catalog refreshed') : (res.error ?? t('刷新失败', 'Refresh failed')),
    });
  }

  const models = status?.models ?? [];

  return (
    <form className="oct-ds-root" onSubmit={handleSave}>
      {notice ? <NoticeBanner tone={notice.tone}>{notice.text}</NoticeBanner> : null}
      {unsavedJumpWarn ? (
        <NoticeBanner tone="warn">
          {t(
            '当前 AGY 主对话桥接配置有未保存修改：请先点击「保存引擎配置」或「放弃修改」，以免丢失草稿。',
            'You have unsaved AGY main-chat bridge changes. Save or discard them first so your draft is not lost.',
          )}
        </NoticeBanner>
      ) : null}

      <SectionHeader
        title={t('引擎与主对话桥接', 'Engine & Reverse MCP Bridge')}
        description={t(
          '控制内置 AGY 主对话反向 MCP 桥接（仅用于 AGY 主对话，派单共享工具请在支持的本机 Agent 设置中配置）。',
          'Configure the embedded AGY reverse MCP bridge (main-chat only; shared tools for supported local-agent delegations live in Agents settings).',
        )}
        actions={
          <div className="oct-ds-inline">
            <ActionButton size="sm" disabled={busy} onClick={handleRefreshModels}>
              {t('刷新模型目录', 'Refresh models')}
            </ActionButton>
            {onOpenDelegationSharedTools ? (
              <ActionButton size="sm" onClick={handleOpenSharedTools}>
                {t('前往派单共享工具设置', 'Open delegation shared tools')}
              </ActionButton>
            ) : null}
          </div>
        }
      />

      <Surface>
        <div className="oct-ds-stack">
          <label className="oct-ds-inline" style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={mcpBridge} onChange={e => setMcpBridge(e.target.checked)} />
            <span>{t('启用主对话模型的反向 MCP 桥接（担任总控必需）', 'Enable Reverse MCP bridge for primary model (required for Coordinator)')}</span>
          </label>
          <label className="oct-ds-inline" style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={quotaAware} onChange={e => setQuotaAware(e.target.checked)} />
            <span>{t('启用多账号额度感知加权调度', 'Enable quota-aware multi-account scheduling')}</span>
          </label>
        </div>

        <div className="oct-ds-grid">
          <Field label={t('agy 可执行文件路径', 'agy binary path')} hint={t('留空自动检测', 'Leave empty for auto-detect')}>
            <input
              ref={binInputRef}
              className="oct-ds-input oct-ds-mono"
              value={agyBin}
              onChange={e => setAgyBin(e.target.value)}
              placeholder="/usr/local/bin/agy"
            />
          </Field>

          <Field label={t('默认模型', 'Default model')}>
            <OctopusSelect
              value={defaultModel}
              onChange={setDefaultModel}
              options={[
                { value: '', label: t('跟随账号默认', 'Follow account default') },
                ...models.map(m => ({ value: m.value, label: m.name })),
              ]}
            />
          </Field>

          <Field label={t('默认推理档位', 'Default reasoning effort')}>
            <input
              className="oct-ds-input"
              value={defaultEffort}
              onChange={e => setDefaultEffort(e.target.value)}
              placeholder="medium / high"
            />
          </Field>

          <Field label={t('地理出口围栏', 'Geo-fence mode')}>
            <OctopusSelect
              value={geoFenceMode}
              onChange={val => setGeoFenceMode(val as GeoFenceMode)}
              options={[
                { value: 'block', label: t('默认阻断（推荐）', 'Block (recommended)') },
                { value: 'strict', label: t('严格拦截', 'Strict') },
                { value: 'warn', label: t('仅提示', 'Warn only') },
                { value: 'off', label: t('关闭', 'Off') },
              ]}
            />
          </Field>
        </div>

        <div className="oct-ds-inline">
          <ActionButton type="submit" tone="primary" size="sm" disabled={busy || !isDirty}>
            {busy ? t('保存中…', 'Saving…') : t('保存引擎配置', 'Save engine settings')}
          </ActionButton>
          {isDirty ? (
            <ActionButton size="sm" disabled={busy} onClick={handleDiscard}>
              {t('放弃修改', 'Discard changes')}
            </ActionButton>
          ) : null}
          {isDirty ? <span className="oct-ds-hint">{t('有未保存的更改', 'Unsaved changes')}</span> : null}
        </div>
      </Surface>
    </form>
  );
}

export function AgyModelRoutingTab({
  status,
  locale,
  onStatusUpdate,
}: {
  status: StatusSnapshot | null;
  locale: 'zh' | 'en';
  onStatusUpdate(next: StatusSnapshot): void;
}) {
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const saved: ModelAccountRoutingConfig = status?.config.modelAccountRouting ?? {};
  const [families, setFamilies] = React.useState<Partial<Record<ModelFamily, { accountId: string; fallback?: AccountRouteFallback }>>>(
    saved.families ?? {},
  );
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState<{ tone: Tone; text: string } | null>(null);

  React.useEffect(() => {
    setFamilies(saved.families ?? {});
  }, [status?.updatedAt]);

  const draft: ModelAccountRoutingConfig = {
    ...(Object.keys(families).length ? { families } : {}),
    ...(saved.models ? { models: saved.models } : {}),
  };
  const dirty = !equalModelAccountRouting(saved, draft);
  const accounts = status?.accounts ?? [];

  return (
    <div className="oct-ds-root">
      {notice ? <NoticeBanner tone={notice.tone}>{notice.text}</NoticeBanner> : null}
      <SectionHeader
        title={t('按模型族分流到指定账号', 'Per-family Account Routing')}
        description={t(
          '可为 Gemini / Claude / GPT 等模型族指定默认托管账号，并选择无额度时自动回退还是严格拒绝。',
          'Pin Gemini, Claude, or GPT model families to a specific AGY account with automatic fallback or strict enforcement.',
        )}
      />

      <Surface>
        {accounts.length === 0 ? (
          <div className="oct-ds-hint">{t('请先添加至少一个 AGY 账号。', 'Add at least one AGY account first.')}</div>
        ) : (
          <table className="oct-ds-table">
            <thead>
              <tr>
                <th>{t('模型族', 'Model family')}</th>
                <th>{t('指定账号', 'Target account')}</th>
                <th>{t('耗尽策略', 'Fallback policy')}</th>
              </tr>
            </thead>
            <tbody>
              {MODEL_FAMILIES.map(fam => {
                const rule = families[fam];
                return (
                  <tr key={fam}>
                    <td className="oct-ds-mono">{fam}</td>
                    <td>
                      <OctopusSelect
                        size="sm"
                        value={rule?.accountId ?? ''}
                        onChange={accountId => {
                          setFamilies(prev => {
                            const next = { ...prev };
                            if (!accountId) delete next[fam];
                            else next[fam] = { accountId, fallback: prev[fam]?.fallback ?? 'auto' };
                            return next;
                          });
                        }}
                        options={[
                          { value: '', label: t('自动轮换', 'Auto rotate') },
                          ...accounts.map(a => ({ value: a.id, label: a.label })),
                        ]}
                      />
                    </td>
                    <td>
                      <OctopusSelect
                        size="sm"
                        disabled={!rule?.accountId}
                        value={rule?.fallback ?? 'auto'}
                        onChange={val => {
                          const fb = val as AccountRouteFallback;
                          setFamilies(prev => (prev[fam] ? { ...prev, [fam]: { ...prev[fam]!, fallback: fb } } : prev));
                        }}
                        options={[
                          { value: 'auto', label: t('自动回退', 'Auto fallback') },
                          { value: 'strict', label: t('严格绑定', 'Strict pin') },
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        <div className="oct-ds-inline">
          <ActionButton
            size="sm"
            tone="primary"
            disabled={busy || !dirty}
            onClick={async () => {
              setBusy(true);
              const res = await saveModelAccountRouting(draft);
              setBusy(false);
              if (res.status) onStatusUpdate(res.status);
              setNotice({
                tone: res.ok ? 'ok' : 'danger',
                text: res.ok ? t('分流规则已保存', 'Routing rules saved') : (res.error ?? t('保存失败', 'Failed to save')),
              });
            }}
          >
            {t('保存分流规则', 'Save rules')}
          </ActionButton>
        </div>
      </Surface>
    </div>
  );
}

export function AgySessionsTab({
  status,
  locale,
  onStatusUpdate,
  onOpenDelegationSharedTools,
}: {
  status: StatusSnapshot | null;
  locale: 'zh' | 'en';
  onStatusUpdate(next: StatusSnapshot): void;
  onOpenDelegationSharedTools?: (() => void) | undefined;
}) {
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  const sessions = status?.sessions ?? [];
  const accounts = status?.accounts ?? [];
  const bridge = status?.mcpBridge;

  return (
    <div className="oct-ds-root">
      {msg ? <NoticeBanner tone="ok">{msg}</NoticeBanner> : null}
      <SectionHeader
        title={t('活跃 ACP 会话', 'Active ACP Sessions')}
        description={t('查看当前常驻进程池中的 AGY 会话上下文占用，按需重置释放。', 'Inspect persistent AGY ACP sessions and reset stale bindings when needed.')}
        actions={
          sessions.length > 0 ? (
            <ActionButton
              size="sm"
              tone="danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                const res = await resetSessions({ kind: 'all' });
                setBusy(false);
                if (res.status) onStatusUpdate(res.status);
                setMsg(res.message);
              }}
            >
              {t('重置全部会话', 'Reset all')}
            </ActionButton>
          ) : null
        }
      />

      {bridge ? (
        <Surface>
          <div className="oct-ds-row">
            <div className="oct-ds-stack" style={{ gap: 2 }}>
              <span className="oct-ds-label">
                {t('主对话反向 MCP 桥接运行态（仅用于 AGY 主对话，不影响派单）', 'Main-chat Reverse MCP Bridge Runtime (AGY main chat only)')}
              </span>
              <span className="oct-ds-hint oct-ds-num">
                {t(
                  `活跃桥接 ${bridge.activeBridges} · 累计调用 ${bridge.totalCalls} · 失败 ${bridge.failedCalls}`,
                  `Active ${bridge.activeBridges} · Total calls ${bridge.totalCalls} · Failed ${bridge.failedCalls}`,
                )}
              </span>
            </div>
            {onOpenDelegationSharedTools ? (
              <ActionButton
                size="sm"
                aria-label={t('前往「代理与账号」的派单共享工具设置', 'Open delegation shared tools in Agents & Accounts')}
                onClick={onOpenDelegationSharedTools}
              >
                {t('前往派单共享工具设置', 'Open delegation shared tools')}
              </ActionButton>
            ) : null}
          </div>
        </Surface>
      ) : null}

      <Surface>
        {sessions.length === 0 ? (
          <div className="oct-ds-hint">{t('当前没有活跃的 AGY ACP 会话。', 'No active AGY ACP sessions.')}</div>
        ) : (
          <table className="oct-ds-table">
            <thead>
              <tr>
                <th>{t('会话', 'Session')}</th>
                <th>{t('账号 / 模型', 'Account / Model')}</th>
                <th>{t('上下文', 'Context')}</th>
                <th>{t('最近活跃', 'Last active')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {sessions.map(s => (
                <tr key={s.dshSessionKey}>
                  <td className="oct-ds-mono">{s.title || s.dshSessionKey.slice(0, 12)}</td>
                  <td>
                    <div>{sessionAccountLabel(s.accountId, accounts)}</div>
                    <div className="oct-ds-hint oct-ds-mono">
                      {s.currentModel}{s.currentEffort ? ` (${effortLabel(s.currentEffort)})` : ''}
                    </div>
                  </td>
                  <td className="oct-ds-num">
                    {s.contextUsed != null
                      ? `${formatCompactTokens(s.contextUsed)} / ${formatCompactTokens(s.contextSize)}`
                      : t('待上报', 'Pending')}
                  </td>
                  <td className="oct-ds-num">{formatShortTime(s.lastActiveAt)}</td>
                  <td>
                    <ActionButton
                      size="sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        const res = await resetSessions({ kind: 'one', sessionKey: s.dshSessionKey });
                        setBusy(false);
                        if (res.status) onStatusUpdate(res.status);
                        setMsg(res.message);
                      }}
                    >
                      {t('重置', 'Reset')}
                    </ActionButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Surface>
    </div>
  );
}
