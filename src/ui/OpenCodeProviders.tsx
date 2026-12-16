import { openCodeDescription } from '../core/opencode.ts';
import * as React from 'react';
import type { LocalAgentModelEntry, LocalAgentStatus } from '../core/local-agents.ts';
import { OPENCODE_PROVIDERS_PATH, publicSnapshot, publicUsage, goWindows, type ConsoleUsage, type OpenCodeAuthAction, type ProviderSnapshot } from '../core/opencode-providers.ts';
import { openCodeAccess, openCodeModelDetail, useZenGrantExpiry } from './route-models.ts';
import type { Translate } from './settings-copy.ts';
import { AccountRequestError } from './account-client.ts';
import { nativeSendMs, nativeTextProviders, type NativeTextRequest } from '../core/opencode-native-text.ts';
import { OpenCodeConnect } from './OpenCodeConnect.tsx';
import { OpenCodeTextTask } from './OpenCodeTextTask.tsx';
import { nativeLoginModel } from '../core/opencode-login.ts';
import {
  hasNativeOrigin,
  nativeOpenCodeURL,
  nativeLoginStore,
  nativeRequestFailure,
  nativeResponse,
  type NativeRequestFailure,
} from './opencode-login-client.ts';

async function post(action: NativeTextRequest | OpenCodeAuthAction | {action:'readProviders' | 'readUsage'}, signal: AbortSignal) {
  const url = nativeOpenCodeURL(OPENCODE_PROVIDERS_PATH);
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
  return nativeResponse(result, json, deadline);
}

function Usage({zh, disabled}: {zh: boolean; disabled: boolean}) {
  const [value, setValue] = React.useState<ConsoleUsage | null | 'loading' | NativeRequestFailure>();
  const pending = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => pending.current?.abort(), []);
  const read = async () => {
    if (pending.current || disabled) return;
    const controller = pending.current = new AbortController();
    setValue('loading');
    try {
      const next = publicUsage(await post({action:'readUsage'}, controller.signal));
      if (!controller.signal.aborted) setValue(next);
    } catch (error) {
      if (!controller.signal.aborted) setValue(nativeRequestFailure(error));
    } finally { pending.current = null; }
  };
  const labels = zh ? {rolling:'滚动窗口', weekly:'本周', monthly:'本月'} : {rolling:'Rolling', weekly:'Weekly', monthly:'Monthly'};
  return <div>
    <button type="button" className="dtr-link" disabled={disabled || value === 'loading'} onClick={read}>
      {value === 'loading' ? (zh ? '正在查询…' : 'Checking…') : zh ? '查询 OpenCode Go 和 Console 用量' : 'Check OpenCode Go and Console usage'}
    </button>
    <div role="status">
      {value && typeof value === 'object' && 'error' in value && (value.error === 'failed' || value.error === 'denied'
        ? zh ? '暂时无法查询用量，请稍后重试。' : 'Usage unavailable. Try again later.' : openCodeDescription(value.error, zh))}
      {value === null && (zh ? '当前没有可查询的 Console 工作区。' : 'No Console workspace available.')}
      {value && typeof value === 'object' && !('error' in value) && <>
        {value.go && goWindows.map(key => {
          const meter = value.go![key];
          return <div key={key}>Go · {labels[key]} · {meter.percent}%
            {meter.limited && (zh ? ' · 已限流' : ' · Limited')}
            {' · '}{zh ? '重置时间 ' : 'Resets '}{new Date(meter.resetsAt).toLocaleString(zh ? 'zh-CN' : 'en')}</div>;
        })}
        <div>{zh ? `Console 共 ${value.budgets} 项预算，${value.reached} 项达到上限。`
          : `Console budgets at limit · ${value.reached} / ${value.budgets}`}</div>
      </>}
      {value !== undefined && <div className="dtr-muted">{zh ? '仅显示当前 OpenCode 工作区的用量，其他供应商的额度未知。'
        : 'Only the current OpenCode workspace is covered. Other providers’ limits are unknown.'}</div>}
    </div>
  </div>;
}

export function OpenCodeProviders({ zh, disabled, savedEnabled, statusModels, refresh }: {
  zh: boolean;
  disabled: boolean;
  savedEnabled?: boolean | undefined;
  statusModels?: readonly LocalAgentModelEntry[] | undefined;
  refresh?: (() => void) | undefined;
}) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const [view, setView] = React.useState<'idle' | 'loading' | NativeRequestFailure | ProviderSnapshot>('idle');
  const [query, setQuery] = React.useState('');
  const [task, setTask] = React.useState<{ model:string; offer:string }>();
  const readButton = React.useRef<HTMLButtonElement>(null);
  const restore = React.useRef(false);
  const current = React.useRef<AbortController | null>(null);
  const sameOrigin = hasNativeOrigin();
  const blocked = disabled || !sameOrigin;
  const store = nativeLoginStore();
  const loginState = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);

  async function read() {
    if (current.current || blocked) return;
    const controller = new AbortController();
    current.current = controller;
    setView('loading');
    try {
      const result = publicSnapshot(await post({ action: 'readProviders' }, controller.signal));
      if (!controller.signal.aborted) {
        setView(result);
        if (savedEnabled) void store.loadStatus();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (savedEnabled) store.reset();
        setView(nativeRequestFailure(error));
      }
    } finally {
      if (current.current === controller) current.current = null;
    }
  }

  React.useEffect(() => {
    if (!blocked && !task) void read();
    return () => { current.current?.abort(); current.current = null; };
  }, [savedEnabled, sameOrigin, blocked, task]);

  React.useLayoutEffect(() => {
    if (!task && restore.current && view !== 'loading' && view !== 'idle') {
      restore.current = false;
      readButton.current?.focus();
    }
  }, [task, view]);

  if (task) return <OpenCodeTextTask {...task} post={post} zh={zh} disabled={blocked}
    close={() => { restore.current = true; setTask(undefined); setView('idle'); setQuery(''); }}/>;

  const snapshot = sameOrigin && typeof view === 'object' && 'sources' in view ? view : undefined;
  const failure = typeof view === 'object' && 'error' in view ? view : undefined;
  const ready = snapshot?.sources.some(s => s.models.length > 0);
  const search = query.trim().toLowerCase();
  const matches = snapshot?.sources.flatMap(source => {
    if (!search || source.integration.toLowerCase().includes(search) ||
        (source.integration === 'google-ai-plan' && 'google ai plan ultra'.includes(search))) return [source];
    const models = source.models.filter(m => m.ref.toLowerCase().includes(search));
    const providers = source.providers.filter(id => id.toLowerCase().includes(search) || models.some(m => m.ref.startsWith(id + '/')));
    return models.length || providers.length ? [{ ...source, providers, models }] : [];
  }) ?? [];
  const count = matches.reduce((total, s) => total + s.models.length, 0);
  const googleHasOffers = snapshot?.sources.find(s => s.integration === 'google')?.models.some(m => !!m.textOffer);
  const names = nativeTextProviders.map(p => p.name).join(zh ? '、' : ', ');
  const eligible = new Map(statusModels?.filter(nativeLoginModel).map(m => [m.id, m.openCode?.workspaceTool]));
  const loginError = savedEnabled && !loginState.busy && loginState.error;
  const diagnostic = failure?.error ?? loginError;

  return <section className="dtr-accounts dtr-providers" aria-label={text('OpenCode 供应商', 'OpenCode providers')}>
    <div className="dtr-local-models-row">
      <strong>{text('OpenCode 供应商', 'OpenCode providers')}</strong>
      {sameOrigin && <button type="button" ref={readButton} className="dtr-link"
        disabled={disabled || view === 'loading' || loginState.busy} onClick={read}>
        {view === 'loading' ? text('正在读取…', 'Loading…') : text('刷新供应商', 'Refresh providers')}
      </button>}
    </div>
    <span>{text('在此直接连接 OpenCode 供应商或切换凭据。启用并保存后，已登录的模型按全局策略和工具能力接单。任务可能发送相关代码、保留历史，消耗订阅额度或按次计费，重试可能额外计费。',
      'Connect OpenCode providers or switch credentials here. Once enabled and saved, signed-in models follow the global write policy and their tool capabilities. Tasks may send relevant code, retain history, use subscription quota or incur charges, including retries.')}</span>
    {sameOrigin && <OpenCodeConnect
      zh={zh}
      disabled={blocked}
      post={post}
      onChanged={() => {
        void read();
        if (savedEnabled) void store.refresh();
        refresh?.();
      }}
    />}
    {(!sameOrigin || failure?.error === 'denied' || loginError === 'denied') && <span role="alert" className="dtr-error">
      {text('请以所有者身份登录 DSH，并从同源的设置页面重试。',
        'Sign in as the DSH owner and retry from the settings page on the same origin.')}
    </span>}
    {diagnostic && diagnostic !== 'failed' && diagnostic !== 'denied' && <span role="alert" className="dtr-error">
      {openCodeDescription(diagnostic, zh)}
    </span>}
    {snapshot && loginError === 'failed' && <span role="alert" className="dtr-error">
      {text('无法核对可派单模型。请检查 OpenCode 的连接后刷新供应商。',
        'Cannot verify models for dispatch. Check the OpenCode connection and refresh providers.')}
    </span>}
    {failure?.error === 'failed' && <span role="alert" className="dtr-error">{text('无法读取供应商。请稍后刷新重试。',
      'Cannot load providers. Refresh to retry.')}</span>}
    <span role="status">{view === 'loading' ? text('正在核对本机服务。', 'Checking the local service.')
      : snapshot && !ready ? text('目录暂未就绪。请稍后重试，空列表不能说明是否已登录。',
        'Catalog not ready. Try again shortly. An empty list says nothing about sign-in.')
      : snapshot && text('已读取原生目录。', 'Native catalog loaded.')}</span>

    {!!snapshot?.sources.length && <>
      {savedEnabled && !loginError && !loginState.busy && !eligible.size && <span className="dtr-muted">
        {text('暂无可派单的原生模型。请在 OpenCode 核对登录与模型状态后刷新。',
          'No signed-in models are ready for dispatch. Check sign-in and model availability in OpenCode, then refresh.')}
      </span>}
      {snapshot.partial && <span>{text('部分目录信息缺失或格式不受支持。', 'Some catalog data is missing or unsupported.')}</span>}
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
      {matches.map(source => {
        const { integration, oauth, keys, env, providers, models } = source;
        const methods = [oauth && 'OAuth × ' + oauth, keys && 'API Key × ' + keys,
          env && text('环境变量', 'Environment') + ' × ' + env].filter(Boolean);
        const plan = integration === 'google-ai-plan';
        const google = integration === 'google';
        const offers = models.filter(m => m.textOffer).length;
        const viewOnly = text('不支持单次文本', 'No one-time text');
        return <div key={integration + (search ? '/search' : '')} className="dtr-provider-item">
          <details open={search ? true : undefined}>
            <summary><strong><bdi>{integration}</bdi></strong> · {source.needsAuth
              ? text(`需重新登录 × ${source.needsAuth}`, `Sign-in required × ${source.needsAuth}`)
              : methods.length
              ? [text('OpenCode 已连接', 'Connected in OpenCode'), ...methods].join(' · ') : text('已发现', 'Discovered')}
              {' · '}{text('模型', 'Models')} {models.length}
              {(plan || google) && <> · {offers ? text(`单次文本 ${offers}`, `One-time text ${offers}`) : text('不支持单次文本', 'No one-time text')}</>}</summary>
            {source.needsAuth && <div>{text('请在 OpenCode 中核对连接并重新登录，再刷新供应商。核对完成前暂停此来源的派单。',
              'Check connections and sign in again in OpenCode, then refresh providers. Dispatch is paused for this source.')}</div>}
            {plan && <div>{text('Google AI Plan（含 Ultra）使用套餐额度。请按完整模型 ID 派单，不会改用同名 Google API Key。',
              'Google AI Plan (including Ultra) uses your subscription. Dispatch by full model ID. A Google API key will not be substituted.')}</div>}
            {google && snapshot?.textEnabled && !!models.length && <div>{offers
              ? text('单次文本使用 OpenCode 当前的 Google API Key，不会改用同名的套餐模型。',
                'One-time text uses the current Google API key in OpenCode. It will never switch to a Plan model with the same name.')
              : googleHasOffers
                ? text('当前搜索结果不支持单次文本。清除搜索可查看其他可发送的模型。',
                  'These results do not support one-time text. Clear the search to see eligible models.')
              : keys && (oauth || env)
                ? text('此来源混用了多种连接，无法确认只用 API Key。请在 OpenCode 核对连接后刷新。',
                  'Mixed connections prevent verification of API key use. Check connections in OpenCode, then refresh.')
                : text('当前列表没有可发送的模型。请在 OpenCode 核对内置 Google API Key 连接和模型设置后刷新。',
                  'No eligible models here. Check the built-in Google API key connection and model settings in OpenCode, then refresh.')}</div>}
            {providers.some(id => id !== integration) && <div>{text('供应商', 'Providers')} · {providers.join(', ')}</div>}
            {!models.length && <div>{text('模型暂未就绪', 'Models not ready')}</div>}
            {models.map(m => <div key={m.ref}>
              <bdi>{m.ref}</bdi>
              <span>{[savedEnabled && !source.needsAuth && eligible.has(m.ref) && (eligible.get(m.ref)
                ? text('可派单 · 支持写入', 'Ready · Supports edits') : text('可派单 · 只读', 'Ready for read-only tasks')),
                !m.enabled && text('已停用', 'Disabled'), m.text && text('文本', 'Text'),
                m.image && text('图片输入', 'Image input'), m.tools && text('工具', 'Tools'),
                m.reasoning && text('推理', 'Reasoning'), google && offers > 0 && !m.textOffer && viewOnly]
                .filter(Boolean).join(' · ') || text('能力未声明', 'Capabilities unspecified')}</span>
              {m.textOffer && <button type="button" className="dtr-link" disabled={blocked}
                aria-label={text('单次文本', 'One-time text') + ' · ' + m.ref}
                onClick={() => setTask({model:m.ref, offer:m.textOffer!})}>{text('单次文本', 'One-time text')}</button>}
            </div>)}
          </details>
        </div>;
      })}
    </div>}

    {snapshot?.textEnabled === false
      ? <span role="status" className="dtr-muted dtr-native-text-secondary">{text('当前仅可查看。要使用支持的内置 API Key 模型，请启用并保存 OpenCode，再刷新。',
        'View only. Enable and save OpenCode, then refresh to use eligible built-in API key models.')}</span>
      : snapshot && <span className="dtr-muted dtr-native-text-secondary">{text(`只发文字？${names} 的部分 API Key 模型支持单次文本，不读取项目。`,
         `For text only, eligible ${names} API key models can send one message without reading your project.`)}</span>}
    {savedEnabled && snapshot?.sources.some(s => ['opencode', 'opencode-go'].includes(s.integration) && (s.oauth || s.keys)) &&
      <Usage zh={zh} disabled={blocked}/>}
  </section>;
}

// Compute this independently, including exact account and grant checks. Even
// a matching display row cannot establish dispatch eligibility.
export function ControlledModels({ status, t, onOpenRouting }: {
  status: LocalAgentStatus | undefined; t: Translate; onOpenRouting?: (() => void) | undefined;
}) {
  const zh = t('language') === 'zh';
  useZenGrantExpiry(status);
  const models = status?.models.flatMap(model => {
    const access = openCodeAccess(status, model);
    if (!access) return [];
    const legacyOnly = Boolean(access.legacy && !access.keyless && !access.native);
    return [<div key={model.id}><bdi>{model.id}</bdi> · {openCodeModelDetail(model, t, legacyOnly)}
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
