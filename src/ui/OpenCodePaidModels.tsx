import * as React from 'react';
import { OctopusSelect } from './OctopusSelect.tsx';
import { OPENCODE_PAID_MODEL_LIMIT, type OpenCodeAccountAction, type OpenCodeAccountList } from '../core/local-agent-accounts.ts';
import type { LocalAgentStatus } from '../core/local-agents.ts';
import { liveZenGrant, paidZenCandidates } from '../core/opencode.ts';

type BillingAction = Extract<OpenCodeAccountAction, { action: 'grantPaid' | 'revokePaid' }>;

export function OpenCodePaidModels({ row, status, expiresAt, zh, busy, disabled, onChange, onCancel }: {
  row: OpenCodeAccountList['accounts'][number];
  status: LocalAgentStatus | undefined;
  expiresAt: number | undefined;
  zh: boolean;
  busy: boolean;
  disabled: boolean;
  onChange(action: BillingAction): void;
  onCancel(): void;
}) {
  const [model, setModel] = React.useState('');
  const [confirmed, setConfirmed] = React.useState(false);
  const [now, setNow] = React.useState(Date.now);
  const grants = row.paidModels?.filter(g => liveZenGrant(g, now)) ?? [];
  const next = Math.min(expiresAt && expiresAt > now ? expiresAt : Infinity, ...grants.map(g => g.expiresAt));
  React.useEffect(() => {
    if (!Number.isFinite(next) || next <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next, now]);
  const candidates = status && row.enabled && (expiresAt === undefined || expiresAt > now)
    ? paidZenCandidates(status, row.accountId).filter(id => !grants.some(g => g.model === id)).sort() : [];
  const atLimit = grants.length >= OPENCODE_PAID_MODEL_LIMIT;
  const canGrant = !busy && !disabled && !atLimit && candidates.includes(model) && confirmed;
  const text = (cn: string, en: string) => zh ? cn : en;
  const grant = () => {
    if (canGrant) onChange({ action: 'grantPaid', accountId: row.accountId, model, confirmCharges: true });
  };
  return <>
    <strong>{row.label} · {text('Zen 付费模型', 'Paid Zen models')}</strong>
    {grants.map(g => <div className="dtr-local-models-row" key={g.model}>
      <span>{g.model}<br/><span className="dtr-muted">{text('到期时间', 'Expires')} {new Date(g.expiresAt).toLocaleString(zh ? 'zh-CN' : 'en')}</span></span>
      <button type="button" className="dtr-danger-button" disabled={busy}
        aria-label={text('撤销', 'Revoke') + ' ' + g.model}
        onClick={() => onChange({ action: 'revokePaid', accountId: row.accountId, model: g.model })}>
        {text('撤销', 'Revoke')}
      </button>
    </div>)}
    {grants.length > 0 && <span>{text('撤销会中止该旧绑定使用此模型的任务，已发送的请求仍可能计费。',
      'Revoking stops active tasks for this binding and model. Requests already sent may incur charges.')}</span>}
    {atLimit ? <span>{text('已达授权上限，请先撤销一项。', 'Authorization limit reached. Revoke a model first.')}</span>
      : !candidates.length ? <span>{text('暂无可授权的模型。请通过 HTTPS 或本机回环地址打开，启用旧绑定并刷新检测。',
        'No models available to authorize. Use HTTPS or localhost, enable this binding and refresh detection.')}</span>
        : <>
          <div className="dtr-field">{text('选择一个付费模型', 'Choose a paid model')}
            <OctopusSelect value={model} disabled={busy || disabled} searchable
              aria-label={text('选择一个付费模型', 'Choose a paid model')}
              placeholder={text('请选择模型', 'Select a model')}
              searchPlaceholder={text('搜索付费模型', 'Search paid models')}
              emptyText={text('没有匹配的付费模型', 'No matching paid models')}
              options={candidates.map(id => ({ value: id, label: id }))}
              onChange={value => { setModel(value); setConfirmed(false); }} />
          </div>
          <span>{text('仅限明确指定此旧绑定和模型的只读任务或绑定场景。24 小时内可多次调用，不设金额上限。',
            'Only read-only tasks or scenarios that specify this binding and model qualify. Repeated calls are allowed for 24 hours without a spending cap.')}</span>
          {model && <label style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
            <input type="checkbox" checked={confirmed} disabled={busy || disabled}
              onChange={e => setConfirmed(e.currentTarget.checked)} />
            <span>{zh ? `我确认 ${row.label} 使用 ${model} 可能产生费用。` : `I understand that using ${model} with ${row.label} may incur charges.`}</span>
          </label>}
        </>}
    <div className="dtr-controls">
      <button type="button" disabled={busy} onClick={onCancel}>{text('关闭', 'Close')}</button>
      {!atLimit && candidates.length > 0 && <button type="button" className="dtr-primary" disabled={!canGrant} onClick={grant}>
        {text('授权 24 小时', 'Authorize for 24 hours')}
      </button>}
    </div>
  </>;
}
