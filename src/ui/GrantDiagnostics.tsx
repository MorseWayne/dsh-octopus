import * as React from 'react';
import type { ModelCatalog } from '../core/recommendations.ts';
import { MODEL_AUTHORIZATION_ENTRY, type GrantDiagnosticKind, type ModelGrantStatus, type Route } from './model-grants.ts';
import { readGrantEvidence, type GrantEvidence, type InventoryReader } from './grant-diagnostics.ts';

export type RecheckOutcome = 'available' | 'served' | 'unchanged' | 'unknown';
export type GrantNoticeStatus = Extract<ModelGrantStatus, { kind: GrantDiagnosticKind }>;

const zh = {
  loading: '正在读取 DSH 子智能体模型授权…',
  checking: '正在检查 DSH 授权组件…',
  unserved: 'DSH 当前未提供子智能体模型授权设置（仍可保存此页配置）。',
  invalid: 'DSH 授权名单无效。请检查是否为空、有重复项或缺少渠道和型号。',
  disabled: 'DSH 模型选择已关闭。显式指定子智能体模型时，仅能选择父会话的模型。',
  missing: '以下模型不在 DSH 子智能体授权名单中：',
  unverifiedList: '需要核对的模型：',
  readOnly: '当前授权设置为只读，请联系管理员。',
  guide: '保存路由不会修改授权。如需授权，请到「插件 → 内置插件配置 → 子智能体 → 模型选择」核对名单后单独保存。',
  unknown: '未能确认授权组件状态。请重新检测；如果仍然失败，可复制诊断信息给维护者。',
  missingComp: '插件清单中没有找到模型授权组件。请让维护者检查 DSH Web 是否安装了匹配版本的子智能体组件。',
  disabledComp: '子智能体模型授权组件未启用。请让维护者启用下方诊断信息中的组件，再重新检测。',
  failed: '模型授权组件启动失败。请把诊断信息发给维护者，修复后重新检测。',
  starting: '模型授权组件已启用，但还未运行。请稍后重新检测。',
  active: '组件已运行，但设置仍不可用。请稍后重新检测；如果持续失败，请复制诊断信息。',
  conflict: (v: string, runtime: string) => `检测到 Codex 子智能体 ${v} 与 DSH ${runtime} 不兼容。`,
  update: (v: string) => `请在插件页更新到 ${v}，然后返回重试。Codex 子智能体本身不需要开启。`,
  noTarget: '请在插件页检查是否有兼容更新。',
  retry: '重新检测',
  openPlugins: '前往插件页授权',
  open: '查看插件',
  copy: '复制诊断信息',
  copied: '已复制',
  manual: '请手动复制下方文字。',
  details: '诊断信息',
  leave: '前往插件页会保留 Octopus 草稿。请在刷新或关闭页面前保存。',
  probeAvailable: '已检测到所需模型已在 DSH 获得授权。如果此提醒未自动消失，可刷新页面同步最新状态。',
  probeServed: 'DSH 已能提供模型授权设置，但所需模型仍需在插件页开启或勾选授权。如果当前状态未更新，可刷新页面后前往授权。',
  probeUnchanged: '已重新检测，DSH 授权状态暂无变化。',
  probeUnknown: '无法从 DSH 获取最新状态。请确认连接后重试。',
};

const en: typeof zh = {
  loading: 'Checking DSH subagent model access…',
  checking: 'Checking the DSH authorization component…',
  unserved: 'DSH is not serving subagent model authorization settings (you can still save changes here).',
  invalid: 'The DSH allowlist is invalid. Check for an empty list, duplicate entries, or missing provider and model IDs.',
  disabled: 'DSH model selection is off. Explicit subagent selections are limited to the parent session’s model.',
  missing: 'These models are not on the DSH subagent allowlist:',
  unverifiedList: 'Models to check:',
  readOnly: 'These permissions are read-only. Contact your administrator.',
  guide: 'Saving routes does not grant access. Review and save permissions separately in Plugins → Built-in plugin settings → Subagent → Model selection.',
  unknown: 'Component status is unknown. Check again or copy the diagnostics for support.',
  missingComp: 'The model authorization component was not found in the plugin inventory. Ask your administrator to check that the matching DSH Web subagent component is installed.',
  disabledComp: 'Subagent model authorization is disabled. Ask your administrator to enable the component named in the diagnostics, then check again.',
  failed: 'The authorization component failed to start. Share the diagnostics with your administrator, then check again after repair.',
  starting: 'The authorization component is enabled but not running. Check again shortly.',
  active: 'The component is running but its settings are unavailable. Check again shortly or copy the diagnostics if this persists.',
  conflict: (v, runtime) => `Codex subagent ${v} is incompatible with DSH ${runtime}.`,
  update: v => `Update it to ${v} in Plugins, then return and retry. The Codex subagent itself may remain disabled.`,
  noTarget: 'Check Plugins for a compatible update.',
  retry: 'Check again',
  openPlugins: 'Open Plugins',
  open: 'View plugin',
  copy: 'Copy diagnostics',
  copied: 'Copied',
  manual: 'Copy the text below manually.',
  details: 'Diagnostics',
  leave: 'Your Octopus draft stays in this window. Save before reloading or closing it.',
  probeAvailable: 'Confirmed: the required models are now authorized in DSH. Refresh the page if this notice does not clear automatically.',
  probeServed: 'DSH now serves model authorization settings, though the required models still need to be enabled or checked in Plugins. Refresh if this notice has not updated.',
  probeUnchanged: 'Checked again: DSH authorization status is unchanged.',
  probeUnknown: 'Could not reach DSH for a fresh status. Check the connection and retry.',
};

const PROBE_KEYS: Record<RecheckOutcome, 'probeAvailable' | 'probeServed' | 'probeUnchanged' | 'probeUnknown'> = {
  available: 'probeAvailable',
  served: 'probeServed',
  unchanged: 'probeUnchanged',
  unknown: 'probeUnknown',
};

const EVIDENCE_KEYS: Record<GrantEvidence['component'], 'unknown' | 'missingComp' | 'disabledComp' | 'failed' | 'starting' | 'active'> = {
  unknown: 'unknown',
  missing: 'missingComp',
  disabled: 'disabledComp',
  failed: 'failed',
  starting: 'starting',
  active: 'active',
};

function formatRoute(route: Route, catalog?: ModelCatalog): { id: string; label?: string } {
  const id = `${route.provider} / ${route.model}`;
  const group = catalog?.groups.find(entry => entry.id === route.provider);
  const model = group?.models.find(entry => entry.id === route.model);
  if (group && model && (group.name !== route.provider || model.name !== route.model)) {
    return { id, label: `${model.name} · ${group.name}` };
  }
  return { id };
}

export const GrantDiagnostics = React.memo(function GrantDiagnostics({
  id, status, locale, catalog, inventory, recheck, openPlugins, openBundle, dirty,
}: {
  id: string;
  status: GrantNoticeStatus;
  locale: 'en' | 'zh';
  catalog?: ModelCatalog | undefined;
  inventory(): InventoryReader | undefined;
  recheck(): Promise<RecheckOutcome>;
  openPlugins?: (() => void) | undefined;
  openBundle?: ((name: string) => void) | undefined;
  dirty: boolean;
}) {
  const t = locale === 'zh' ? zh : en;
  const [attempt, retry] = React.useReducer((v: number) => v + 1, 0);
  const [evidence, setEvidence] = React.useState<GrantEvidence>();
  const [probe, setProbe] = React.useState<RecheckOutcome>();
  const [copy, setCopy] = React.useState<'copied' | 'manual'>();
  React.useEffect(() => {
    let live = true;
    setEvidence(undefined);
    setCopy(undefined);
    setProbe(undefined);
    if (attempt) void recheck().then(outcome => { if (live) setProbe(outcome); }, () => { if (live) setProbe('unknown'); });
    if (status.kind === 'unserved') void readGrantEvidence(inventory()).then(value => { if (live) setEvidence(value); });
    return () => { live = false; };
  }, [attempt, status.kind, inventory, recheck]);

  const conflict = evidence?.conflict;
  const modelsToShow = status.kind === 'missing' ? status.missing : status.required;
  const showPathGuide = status.kind === 'disabled' || status.kind === 'missing' || status.kind === 'invalid'
    || (status.kind === 'unserved' && evidence?.component === 'active');
  const canNavigate = !conflict && Boolean(openPlugins);
  const report = JSON.stringify({
    component: MODEL_AUTHORIZATION_ENTRY,
    settings: status.kind,
    ...(status.readOnly && { readOnly: true }),
    ...(status.kind === 'missing' && { missingModels: status.missing }),
    ...(evidence && { status: evidence.component }),
    ...(conflict && { conflict }),
  }, null, 2);

  return <section id={id} tabIndex={-1} className="dtr-card dtr-note dtr-diagnostics" aria-labelledby={`${id}-summary`}>
    <p id={`${id}-summary`} role="status"><strong>{t[status.kind]}</strong></p>
    {status.kind !== 'loading' && modelsToShow.length > 0 && <>
      {status.kind !== 'missing' && <p className="dtr-muted">{t.unverifiedList}</p>}
      <ul className="dtr-diagnostics-models">
        {modelsToShow.map(route => {
          const item = formatRoute(route, catalog);
          return <li key={item.id}><code>{item.id}</code>{item.label ? ` · ${item.label}` : ''}</li>;
        })}
      </ul>
    </>}
    {status.kind === 'unserved' && <p>{!evidence ? t.checking : t[EVIDENCE_KEYS[evidence.component]]}</p>}
    {conflict && <p>{t.conflict(conflict.installed, conflict.runtime)} {conflict.offered ? t.update(conflict.offered) : t.noTarget}</p>}
    {status.readOnly && <p>{t.readOnly}</p>}
    {showPathGuide && <p>{t.guide}</p>}
    {probe && <p role="status">{t[PROBE_KEYS[probe]]}</p>}
    <div className="dtr-inline">
      {status.kind !== 'loading' && <button type="button" onClick={retry}>{t.retry}</button>}
      {status.kind !== 'loading' && canNavigate && <button type="button" onClick={openPlugins}>{t.openPlugins}</button>}
      {conflict && openBundle && <button type="button" onClick={() => openBundle(conflict.name)}>{t.open}</button>}
      {status.kind !== 'loading' && <button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(report); setCopy('copied'); } catch { setCopy('manual'); }
      }}>{t.copy}</button>}
    </div>
    {dirty && (canNavigate || (conflict && openBundle)) && <p className="dtr-muted">{t.leave}</p>}
    {copy && <p role="status">{t[copy]}</p>}
    {status.kind !== 'loading' && <details key={copy === 'manual' ? 'manual' : 'details'} open={copy === 'manual' || undefined}><summary>{t.details}</summary><pre>{report}</pre></details>}
  </section>;
});
