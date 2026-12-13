import * as React from 'react';
import type { LocalAgentStatus } from '../core/local-agents.ts';
import { OPENCODE_PROVIDERS_PATH, publicSnapshot, type ProviderSnapshot } from '../core/opencode-providers.ts';
import { openCodeAccess, openCodeModelDetail, useZenGrantExpiry } from './route-models.ts';
import type { Translate } from './settings-copy.ts';
import { AccountRequestError, trustedSettingsOrigin } from './account-client.ts';
import { nativeSendMs, nativeTextProviders, type NativeTextRequest } from '../core/opencode-native-text.ts';
import { OpenCodeTextTask } from './OpenCodeTextTask.tsx';

async function post(action: NativeTextRequest | {action:'readProviders'; authorize:true}, signal: AbortSignal) {
  const url = new URL(OPENCODE_PROVIDERS_PATH, document.baseURI);
  if (url.origin !== location.origin || url.username || url.password || !trustedSettingsOrigin(location.origin))
    throw new AccountRequestError(403);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(action.action === 'sendText' ? nativeSendMs + 5000 : 15_000)]);
  const result = await fetch(url, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    referrerPolicy: 'strict-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(action),
    signal: deadline,
  });
  const json = result.headers.get('content-type')?.split(';')[0]?.trim() === 'application/json';
  if (action.action === 'sendText' && (!result.ok || !json)) {
    // An HTTP status alone cannot establish whether a generation reached OpenCode.
    const error = json && result.status === 409 ? (await result.json())?.error : undefined;
    throw new AccountRequestError(error === 'review_required' || error === 'text_unavailable' ? 409 : 502);
  }
  if (!result.ok || !json)
    throw new AccountRequestError(result.status);
  const body = await result.json();
  deadline.throwIfAborted();
  return body;
}

// This view has no access to a routing draft, discovery store or account action.
export function OpenCodeProviders({ zh, disabled }: { zh: boolean; disabled: boolean }) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const [view, setView] = React.useState<'idle' | 'loading' | 'failed' | 'denied' | ProviderSnapshot>('idle');
  const [query, setQuery] = React.useState('');
  const [task, setTask] = React.useState<{ model:string; offer:string }>();
  const readButton = React.useRef<HTMLButtonElement>(null);
  const restore = React.useRef(false);
  React.useLayoutEffect(() => {
    if (!task && restore.current) {
      restore.current = false;
      readButton.current?.focus();
    }
  }, [task]);
  const current = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => { current.current?.abort(); current.current = null; }, []);
  const secure = trustedSettingsOrigin(location.origin);
  async function read() {
    if (current.current || disabled || !secure) return;
    const controller = new AbortController();
    current.current = controller;
    setQuery('');
    setView('loading');
    try {
      const result = publicSnapshot(await post({ action: 'readProviders', authorize: true }, controller.signal));
      if (!controller.signal.aborted) setView(result);
    } catch (error) {
      if (!controller.signal.aborted)
        setView(error instanceof AccountRequestError && [401, 403].includes(error.status) ? 'denied' : 'failed');
    } finally {
      if (current.current === controller) current.current = null;
    }
  }
  if (task) return <OpenCodeTextTask {...task} post={post} zh={zh} disabled={disabled || !secure}
    close={() => { restore.current = true; setTask(undefined); setView('idle'); setQuery(''); }}/>;
  const snapshot = typeof view === 'object' ? view : undefined;
  const ready = snapshot?.sources.some(s => s.models.length > 0);
  const search = query.trim().toLowerCase();
  const matches = snapshot?.sources.flatMap(source => {
    if (!search || source.integration.toLowerCase().includes(search)) return [source];
    const models = source.models.filter(m => m.ref.toLowerCase().includes(search));
    const providers = source.providers.filter(id => id.toLowerCase().includes(search));
    return models.length || providers.length ? [{ ...source, providers, models }] : [];
  }) ?? [];
  const count = matches.reduce((total, s) => total + s.models.length, 0);
  const names = nativeTextProviders.map(p => p.name).join(zh ? '、' : ', ');
  return <section className="dtr-accounts dtr-providers" aria-label={text('OpenCode 供应商', 'OpenCode providers')}>
    <span>{text('在 OpenCode 中登录和切换账号。每次授权只读取运行中服务的供应商、连接数量和模型，关闭后清除。',
      'Sign in and switch accounts in OpenCode. Each read shows providers, connection counts and models from the running service. Closing clears the list.')}</span>
    <div className="dtr-local-models-row">
      <strong>{text('原生目录与单次文本', 'Native catalog and one-time text')}</strong>
      {secure && <button type="button" ref={readButton} className="dtr-link" disabled={disabled || view === 'loading'} onClick={read}>
        {view === 'loading' ? text('正在读取…', 'Reading…') : view === 'idle' ? text('授权读取一次', 'Allow one read')
          : ready ? text('再次授权读取', 'Allow another read') : text('授权并重试', 'Allow and retry')}
      </button>}
    </div>
    {snapshot?.textEnabled === false
      ? <span role="status">{text('当前仅可查看。要发送单次文本，请启用并保存 OpenCode，再重新读取目录。',
        'View only. Enable and save OpenCode, then read the catalog again to send text.')}</span>
      : <span>{text(`单次文本支持 ${names} 的内置 API Key 模型。通过校验后会显示发送入口。`,
        `One-time text is available for eligible built-in API key models from ${names}.`)}</span>}
    <span>{text('Google AI Plan（含 Ultra）的 OAuth 与无状态文本接口不兼容。OAuth 和其他来源仅供查看，不转入会话。',
      'Google AI Plan OAuth, including Ultra, is incompatible with stateless text. OAuth and other sources are view-only. No session fallback.')}</span>
    {(!secure || view === 'denied') && <span role="alert">{text('请以所有者身份访问 DSH 自身提供的 HTTPS。使用 HTTP 时，DSH 必须只监听回环地址，并从本机通过回环地址访问。',
      'Open DSH as the owner over HTTPS served by DSH. For HTTP, DSH must listen only on loopback and you must connect from localhost.')}</span>}
    {view === 'failed' && <span role="alert">{text('服务不可用或未通过校验。请确认本机官方 Linux x64 OpenCode 2.5.1 服务已运行，再重试。',
      'Service unavailable or unverified. Check that the official Linux x64 OpenCode 2.5.1 service is running locally, then retry.')}</span>}
    <span role="status">{view === 'loading' ? text('正在核对本机服务。', 'Checking the local service.')
      : snapshot && !ready ? text('目录暂未就绪。请稍后重试，空列表不能说明是否已登录。',
        'Catalog not ready. Try again shortly. An empty list says nothing about sign-in.')
      : snapshot && text('已读取原生目录。', 'Native catalog loaded.')}</span>
    {!!snapshot?.sources.length && <span>{text('目录不保证访问权益。代码任务和场景路由请看「Octopus 可派单模型」。',
      'Access is unverified. For code tasks and routing, see “Models eligible for Octopus dispatch”.')}</span>}
    {snapshot?.partial && <span>{text('部分目录信息缺失或格式不受支持。', 'Some catalog data is missing or unsupported.')}</span>}
    {!!snapshot?.sources.length && <>
      <label className="dtr-field">{text('搜索原生供应商或模型', 'Search native providers or models')}
        <input type="search" autoComplete="off" spellCheck={false} value={query}
          onChange={event => setQuery(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Escape' && query && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
            }
          }}/>
      </label>
      <span role="status">{matches.length
        ? text(`匹配 ${count} 个模型`, `Matching models · ${count}`)
        : text('未找到匹配的供应商或模型。', 'No matching providers or models.')}</span>
    </>}
    {!!matches.length && <div className="dtr-provider-list">
      {matches.map(({ integration, oauth, keys, env, providers, models }) => {
        const methods = [oauth && 'OAuth × ' + oauth, keys && 'API Key × ' + keys,
          env && text('环境变量', 'Environment') + ' × ' + env].filter(Boolean);
        return <details key={integration + (search ? '/search' : '')} open={search ? true : undefined}>
          <summary><strong><bdi>{integration}</bdi></strong> · {methods.length
            ? [text('OpenCode 已连接', 'Connected in OpenCode'), ...methods].join(' · ') : text('已发现', 'Discovered')}
            {' · '}{text('模型', 'Models')} {models.length}</summary>
          {providers.some(id => id !== integration) && <div>{text('供应商', 'Providers')} · {providers.join(', ')}</div>}
          {!models.length && <div>{text('模型暂未就绪', 'Models not ready')}</div>}
          {models.map(m => <div key={m.ref}>
            <bdi>{m.ref}</bdi>
            <span>{[!m.enabled && text('已停用', 'Disabled'), m.text && text('文本', 'Text'),
              m.image && text('图片输入', 'Image input'), m.tools && text('工具', 'Tools'),
              m.reasoning && text('推理', 'Reasoning')].filter(Boolean).join(' · ') || text('能力未声明', 'Capabilities unspecified')}</span>
            {m.textOffer && <button type="button" className="dtr-link" disabled={disabled || !secure}
              aria-label={text('单次文本', 'One-time text') + ' · ' + m.ref}
              onClick={() => setTask({model:m.ref, offer:m.textOffer!})}>{text('单次文本', 'One-time text')}</button>}
          </div>)}
        </details>;
      })}
    </div>}
  </section>;
}

// Compute this independently, including exact account and grant checks. Even
// an identical provider/model in the native catalog confers no eligibility.
export function ControlledModels({ status, t, onOpenRouting }: {
  status: LocalAgentStatus | undefined; t: Translate; onOpenRouting?: (() => void) | undefined;
}) {
  const zh = t('language') === 'zh';
  useZenGrantExpiry(status);
  const models = status?.models.flatMap(model => {
    const access = openCodeAccess(status, model);
    if (!access) return [];
    return [<div key={model.id}><bdi>{model.id}</bdi> · {openCodeModelDetail(model, t, !access.keyless)}
      {access.keyless && access.legacy && (zh ? ' · 也可指定旧绑定（只读）' : ' · Also available via a read-only legacy binding')}
    </div>];
  });
  return models?.length ? <div className="dtr-controlled-models">
    <details>
      <summary>{zh ? 'Octopus 可派单模型' : 'Models eligible for Octopus dispatch'} · {models.length}</summary>
      <div className="dtr-local-models-list">{models}</div>
    </details>
    {onOpenRouting && <button type="button" className="dtr-link" onClick={onOpenRouting}>
      {zh ? '前往场景路由' : 'Go to Scenario routing'}
    </button>}
  </div> : <span>{zh ? 'Octopus 可派单渠道暂未就绪，请检查设置并刷新检测。'
    : 'No Octopus dispatch channel is ready. Check settings and refresh detection.'}</span>;
}
