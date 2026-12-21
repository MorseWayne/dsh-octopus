import * as React from 'react';
import { effortLabel, sortedEfforts } from '../../../core/agy-effort.ts';
import type { AccountHealthSnapshot, AccountModelCatalogSnapshot } from '../../../core/agy-types.ts';
import { ActionButton } from '../../design/primitives.tsx';

type Failure = NonNullable<AccountModelCatalogSnapshot['failure']>;
const COMPACT_ROWS = 3;
const ZH_EFFORTS: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };

function diagnostic(failure: Failure, zh: boolean): string {
  const t = (cn: string, en: string) => zh ? cn : en;
  const stage = {
    startup: t('启动 AGY', 'AGY startup'),
    auth: t('验证身份', 'Authentication'),
    session: t('创建 ACP 会话', 'ACP session setup'),
    catalog: t('获取模型列表', 'Model discovery'),
    account: t('检查账号', 'Account check'),
  }[failure.stage];
  const reason = {
    timeout: t('超时，请检查网络或代理后重试。', 'Timed out. Check your network or proxy and retry.'),
    auth: t('认证失败，请重新登录后重试。', 'Sign-in failed. Sign in again and retry.'),
    blocked: t('访问受限，请完成账号验证或联系管理员。', 'Access blocked. Verify the account or contact your administrator.'),
    empty: failure.stage === 'session'
      ? t('未返回会话 ID，请检查 CLI 版本并重试。', 'Missing session ID. Check the CLI version and retry.')
      : t('未返回模型，请核对账号和项目的模型权限。', 'No models returned. Check model access for this account and project.'),
    unselectable: t('没有可选模型，请检查 CLI 版本和模型权限。', 'No selectable models. Check the CLI version and model access.'),
    unavailable: failure.stage === 'account'
      ? t('账号不可用，请确认已启用并登录。', 'Account unavailable. Check that it is enabled and signed in.')
      : t('服务不可用，请运行环境自检后重试。', 'Unavailable. Check the environment and retry.'),
  }[failure.reason];
  return [stage, reason].join(' · ');
}

interface Props {
  account: AccountHealthSnapshot;
  locale: 'zh' | 'en';
  checking: boolean;
  disabled: boolean;
  onCheck(): Promise<boolean>;
}

export function AgyAccountModels({ account, locale, checking, disabled, onCheck }: Props) {
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => zh ? cn : en;
  const time = (at: number) => new Date(at).toLocaleString(zh ? 'zh-CN' : 'en', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const catalog = account.modelCatalog;
  const { checkedAt, failure, models = [] } = catalog ?? {};
  const [showIds, setShowIds] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  const [failedCheck, setFailedCheck] = React.useState<{ checkedAt: number | undefined } | null>(null);
  const unavailable = failedCheck && failedCheck.checkedAt === checkedAt && !failure;
  const stale = failure || unavailable;
  // Use the full catalog so column positions stay stable when the list expands.
  const efforts = sortedEfforts(models.flatMap(model => model.efforts));
  const rows = expanded ? models : models.slice(0, COMPACT_ROWS);
  const hasIds = models.some(model => model.name && model.name !== model.value);
  const tableId = React.useId();

  return (
    <div className="oct-ds-stack oct-agy-models">
      <div className="oct-ds-row">
        <strong>
          {t('支持模型', 'Supported models')}
          {models.length ? <span className="oct-ds-hint oct-ds-num"> {models.length}</span> : null}
        </strong>
        <div className="oct-ds-inline">
          {hasIds ? (
            <ActionButton size="sm" className="oct-agy-models-ids" aria-controls={tableId} aria-pressed={showIds}
              onClick={() => setShowIds(value => !value)}>
              {showIds ? t('隐藏 ID', 'Hide IDs') : t('显示 ID', 'Show IDs')}
            </ActionButton>
          ) : null}
          <ActionButton
            size="sm"
            disabled={disabled || checking}
            aria-label={`${t('检测模型', 'Check models')} · ${account.label}`}
            aria-busy={checking}
            onClick={async () => {
              setFailedCheck(null);
              if (!(await onCheck())) setFailedCheck({ checkedAt });
            }}
          >
            {checking ? t('检测中…', 'Checking…') : t('检测模型', 'Check models')}
          </ActionButton>
        </div>
      </div>
      <div className="oct-ds-stack oct-ds-hint" style={{ gap: 4 }} role="status" aria-busy={checking}>
        {failure ? (
          <span style={{ color: 'color-mix(in srgb, var(--oct-danger) 72%, var(--oct-text))' }}>{time(failure.at)} · {diagnostic(failure, zh)}</span>
        ) : unavailable ? (
          <span style={{ color: 'var(--oct-danger)' }}>{t('检测失败，请检查连接后重试。', 'Check failed. Check the connection and retry.')}</span>
        ) : null}
        {models.length ? (
          <span className="oct-ds-num">
            {stale ? t('上次成功结果，可能已过期', 'Previous results may be stale') : t('检测于', 'Checked')}
            {checkedAt ? ` ${time(checkedAt)}` : ' —'}
            {!catalog?.complete ? t(' · 部分列表', ' · Partial list') : null}
            {t(' · 未测试推理', ' · Inference untested')}
          </span>
        ) : !stale ? (
          <span>{t('尚未检测', 'Not checked yet')}</span>
        ) : null}
      </div>
      {models.length ? (
        <div className="oct-agy-models-scroll">
          <table id={tableId} className="oct-agy-models-table" aria-label={`${account.label} · ${t('支持模型', 'Supported models')}`}>
            <thead>
              <tr>
                <th scope="col">{efforts.length ? t('模型 / 推理强度', 'Model / Effort') : t('模型', 'Model')}</th>
                {efforts.map(effort => (
                  <th key={effort} scope="col" title={effort}>
                    {zh && Object.hasOwn(ZH_EFFORTS, effort) ? ZH_EFFORTS[effort] : effortLabel(effort)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(model => (
                <tr key={model.value}>
                  <th scope="row">
                    {model.name || model.value}
                    {showIds && model.name && model.name !== model.value ? <code className="oct-ds-mono">{model.value}</code> : null}
                  </th>
                  {efforts.map(effort => {
                    const listed = model.efforts.includes(effort);
                    const label = listed ? t('已列出', 'Listed') : t('未列出', 'Not listed');
                    return (
                      <td key={effort} title={`${effort} · ${label}`}>
                        <svg data-listed={listed} width="16" height="16" viewBox="0 0 16 16" role="img" aria-label={label}
                          fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                          <path d={listed ? 'M3 8l3 3 7-7' : 'M5 8h6'} />
                        </svg>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {models.length > COMPACT_ROWS ? (
        <ActionButton className="oct-agy-models-more" aria-controls={tableId} aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}>
          {expanded ? t('收起', 'Show less') : t(`查看全部 ${models.length} 个模型`, `Show all ${models.length} models`)}
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6l5 5 5-5" />
          </svg>
        </ActionButton>
      ) : null}
    </div>
  );
}
