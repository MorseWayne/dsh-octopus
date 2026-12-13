import * as React from 'react';
import { availableModelEfforts, type LocalAgentStatus } from '../core/local-agents.ts';
import { OPENCODE_PROVIDERS_PATH, publicSnapshot, type ProviderSnapshot } from '../core/opencode-providers.ts';
import { AccountRequestError, trustedKeyOrigin } from './account-client.ts';

async function readProviders(signal: AbortSignal) {
  const url = new URL(OPENCODE_PROVIDERS_PATH, document.baseURI);
  if (url.origin !== location.origin || url.username || url.password || !trustedKeyOrigin(location.origin))
    throw new AccountRequestError(403);
  const result = await fetch(url, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    referrerPolicy: 'strict-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'readProviders', authorize: true }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!result.ok || result.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json')
    throw new AccountRequestError(result.status);
  return publicSnapshot(await result.json());
}

// This view has no access to a routing draft, discovery store or account action.
export function OpenCodeProviders({ zh, disabled }: { zh: boolean; disabled: boolean }) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const [view, setView] = React.useState<'idle' | 'loading' | 'failed' | 'denied' | ProviderSnapshot>('idle');
  const current = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => { current.current?.abort(); current.current = null; }, []);
  const secure = trustedKeyOrigin(location.origin);
  async function read() {
    if (current.current || disabled || !secure) return;
    const controller = new AbortController();
    current.current = controller;
    setView('loading');
    try {
      const result = await readProviders(controller.signal);
      if (!controller.signal.aborted) setView(result);
    } catch (error) {
      if (!controller.signal.aborted)
        setView(error instanceof AccountRequestError && [401, 403].includes(error.status) ? 'denied' : 'failed');
    } finally {
      if (current.current === controller) current.current = null;
    }
  }
  const snapshot = typeof view === 'object' ? view : undefined;
  const ready = snapshot?.sources.some(s => s.models.length > 0);
  return <section className="dtr-accounts dtr-providers" aria-label={text('OpenCode 供应商', 'OpenCode providers')}>
    <span>{text('请在 OpenCode 中登录、授权 OAuth 或配置 API Key。Octopus 仅本次读取运行中服务的供应商、连接数量与模型，关闭后清除。',
      'Manage sign-in, OAuth and API keys in OpenCode. Read providers, connection counts and models once from the running service. Closing clears the list.')}</span>
    <div className="dtr-local-models-row">
      <strong>{text('原生目录 · 仅查看，不可派单', 'Native catalog · View only, unavailable for dispatch')}</strong>
      {secure && <button type="button" className="dtr-link" disabled={disabled || view === 'loading'} onClick={read}>
        {view === 'loading' ? text('正在读取…', 'Reading…') : view === 'idle' ? text('授权读取一次', 'Allow one read')
          : ready ? text('再次授权读取', 'Allow another read') : text('授权并重试', 'Allow and retry')}
      </button>}
    </div>
    {(!secure || view === 'denied') && <span role="alert">{text('请以所有者身份访问 DSH 自身提供的 HTTPS。使用 HTTP 时，DSH 必须只监听回环地址，并从本机通过回环地址访问。',
      'Open DSH as the owner over HTTPS served by DSH. For HTTP, DSH must listen only on loopback and you must connect from localhost.')}</span>}
    {view === 'failed' && <span role="alert">{text('服务不可用或未通过校验。请确认本机官方 Linux x64 OpenCode 2.5.1 服务已运行，再重试。',
      'Service unavailable or unverified. Check that the official Linux x64 OpenCode 2.5.1 service is running locally, then retry.')}</span>}
    <span role="status">{view === 'loading' ? text('正在核对本机服务。', 'Checking the local service.')
      : snapshot && !ready ? text('目录暂未就绪。请稍后重试，空列表不能说明是否已登录。',
        'Catalog not ready. Try again shortly. An empty list says nothing about sign-in.')
      : snapshot && text('已读取原生目录。', 'Native catalog loaded.')}</span>
    {!!snapshot?.sources.length && <span>{text('已连接仅表示 OpenCode 列出了连接，未验证权益或推理能力。',
      'Connected means OpenCode reports a connection. Access and inference are unverified.')}</span>}
    {snapshot?.partial && <span>{text('部分目录信息缺失或格式不受支持。', 'Some catalog data is missing or unsupported.')}</span>}
    {!!snapshot?.sources.length && <div className="dtr-provider-list">
      {snapshot.sources.map(({ integration, oauth, keys, env, providers, models }) => {
        const methods = [oauth && 'OAuth × ' + oauth, keys && 'API Key × ' + keys,
          env && text('环境变量', 'Environment') + ' × ' + env].filter(Boolean);
        return <details key={integration}>
          <summary><strong><bdi>{integration}</bdi></strong> · {methods.length
            ? [text('已连接', 'Connected'), ...methods].join(' · ') : text('已发现', 'Discovered')}
            {' · '}{text('模型', 'Models')} {models.length}</summary>
          {providers.some(id => id !== integration) && <div>{text('供应商', 'Providers')} · {providers.join(', ')}</div>}
          {!models.length && <div>{text('模型暂未就绪', 'Models not ready')}</div>}
          {models.map(m => <div key={m.ref}>
            <bdi>{m.ref}</bdi>
            <span>{[!m.enabled && text('已停用', 'Disabled'), m.text && text('文本', 'Text'),
              m.image && text('图片输入', 'Image input'), m.tools && text('工具', 'Tools'),
              m.reasoning && text('推理', 'Reasoning')].filter(Boolean).join(' · ')}</span>
          </div>)}
        </details>;
      })}
    </div>}
  </section>;
}

// Compute this independently, including exact account and grant checks. Even
// an identical provider/model in the native catalog confers no eligibility.
export function ControlledModels({ status, zh }: { status: LocalAgentStatus | undefined; zh: boolean }) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => {
    const deadlines = status?.accounts?.flatMap(account => Object.values(account.zenPaidUntil ?? {})) ?? [];
    const next = Math.min(...deadlines.filter(deadline => deadline > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [status, now]);
  const models = status?.models.flatMap(model => {
    const keyless = !!availableModelEfforts(status, model);
    const named = status.accounts?.some(account => availableModelEfforts(status, model, account.accountId));
    return keyless || named ? [<div key={model.id}><bdi>{model.id}</bdi> · {[
      keyless && (zh ? '免密' : 'Keyless'), named && (zh ? '指定已有绑定' : 'Explicit binding'),
    ].filter(Boolean).join(' / ')}</div>] : [];
  });
  return models?.length ? <details className="dtr-controlled-models">
    <summary>{zh ? 'Octopus 可派单模型' : 'Models eligible for Octopus dispatch'} · {models.length}</summary>
    <div className="dtr-local-models-list">{models}</div>
  </details> : <span>{zh ? 'Octopus 可派单渠道暂未就绪，请检查设置并刷新检测。'
    : 'No Octopus dispatch channel is ready. Check settings and refresh detection.'}</span>;
}
