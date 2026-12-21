import * as React from 'react';
import type { AccountHealthSnapshot, AccountModelCatalogSnapshot } from '../../../core/agy-types.ts';
import { ActionButton } from '../../design/primitives.tsx';

type Failure = NonNullable<AccountModelCatalogSnapshot['failure']>;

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
    empty: t('未返回模型，请核对账号和项目的模型权限。', 'No models returned. Check model access for this account and project.'),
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
  const [failedCheck, setFailedCheck] = React.useState<{ checkedAt: number | undefined } | null>(null);
  const unavailable = failedCheck && failedCheck.checkedAt === checkedAt && !failure;
  const stale = failure || unavailable;
  const listStyle = { listStyle: 'none', padding: 0, margin: 0, color: 'var(--oct-text)' };
  const rows = models.map(model => (
    <li key={model.value}>
      {model.name !== model.value ? <span>{model.name} </span> : null}
      <span className="oct-ds-mono oct-ds-hint">{model.value}</span>
      {model.efforts.length ? (
        <span className="oct-ds-hint"> · {t('推理强度', 'Effort')} {model.efforts.join(' / ')}</span>
      ) : null}
    </li>
  ));

  return (
    <div className="oct-ds-stack" style={{ gap: 4, overflowWrap: 'anywhere' }}>
      <div className="oct-ds-row">
        <strong>
          {t('支持模型', 'Supported models')}
          {models.length ? ` (${models.length})` : null}
        </strong>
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
      <div className="oct-ds-stack oct-ds-hint" style={{ gap: 4 }} role="status" aria-busy={checking}>
        {failure ? (
          <span style={{ color: 'var(--oct-danger)' }}>{time(failure.at)} · {diagnostic(failure, zh)}</span>
        ) : unavailable ? (
          <span style={{ color: 'var(--oct-danger)' }}>{t('检测失败，请检查连接后重试。', 'Check failed. Check the connection and retry.')}</span>
        ) : null}
        {models.length ? (
          <>
            <span className="oct-ds-num">
              {stale ? t('上次成功结果，可能已过期', 'Previous results may be stale') : t('检测于', 'Checked')}
              {checkedAt ? ` ${time(checkedAt)}` : ' —'}
              {!catalog?.complete ? t(' · 部分列表', ' · Partial list') : null}
              {t(' · 未测试推理', ' · Inference untested')}
            </span>
            <ul style={listStyle}>
              {rows.slice(0, 3)}
            </ul>
            {rows.length > 3 ? (
              <details>
                <summary style={{ cursor: 'pointer' }}>{t(`其余 ${rows.length - 3} 个模型`, rows.length === 4 ? '1 more model' : `${rows.length - 3} more models`)}</summary>
                <ul style={listStyle}>{rows.slice(3)}</ul>
              </details>
            ) : null}
          </>
        ) : !stale ? (
          <span>{t('尚未检测', 'Not checked yet')}</span>
        ) : null}
      </div>
    </div>
  );
}
