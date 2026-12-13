import * as React from 'react';
import type { LocalAgentModelEntry, LocalAgentStatus } from '../core/local-agents.ts';
import { OPENCODE_PROVIDERS_PATH, publicSnapshot, type ProviderSnapshot } from '../core/opencode-providers.ts';
import { openCodeAccess, openCodeModelDetail, useZenGrantExpiry } from './route-models.ts';
import type { Translate } from './settings-copy.ts';
import { AccountRequestError, trustedSettingsOrigin } from './account-client.ts';
import { nativeSendMs, nativeTextProviders, type NativeTextRequest } from '../core/opencode-native-text.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import { OpenCodeTextTask } from './OpenCodeTextTask.tsx';
import { nativeLoginModel } from '../core/opencode-login.ts';
import {
  MAX_NATIVE_LOGIN_PROVIDERS,
  classifyNativeSource,
  nativeLoginStore,
} from './opencode-login-client.ts';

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
export function OpenCodeProviders({ zh, disabled, savedEnabled, statusModels }: {
  zh: boolean;
  disabled: boolean;
  savedEnabled?: boolean | undefined;
  statusModels?: readonly LocalAgentModelEntry[] | undefined;
}) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const [view, setView] = React.useState<'idle' | 'loading' | 'failed' | 'denied' | ProviderSnapshot>('idle');
  const [query, setQuery] = React.useState('');
  const [task, setTask] = React.useState<{ model:string; offer:string }>();
  const [selectedProviders, setSelectedProviders] = React.useState<string[]>([]);
  const [automaticProvider, setAutomaticProvider] = React.useState('');
  const [acceptHistory, setAcceptHistory] = React.useState(false);
  const [acceptConfig, setAcceptConfig] = React.useState(false);
  const [acceptCharges, setAcceptCharges] = React.useState(false);
  const readButton = React.useRef<HTMLButtonElement>(null);
  const refreshButton = React.useRef<HTMLButtonElement>(null);
  const loginRegion = React.useRef<HTMLDivElement>(null);
  const restore = React.useRef(false);
  const pendingFocus = React.useRef<'login' | 'read' | 'refresh' | null>(null);
  const store = nativeLoginStore();
  const loginState = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const secure = typeof location !== 'undefined' && trustedSettingsOrigin(location.origin);

  React.useEffect(() => {
    if (savedEnabled === true && secure) {
      void store.ensureStatus();
    }
  }, [store, savedEnabled, secure]);

  React.useLayoutEffect(() => {
    if (!task && restore.current) {
      restore.current = false;
      readButton.current?.focus();
    }
  }, [task]);

  React.useLayoutEffect(() => {
    if (loginState.busy || !pendingFocus.current) return;
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target === 'refresh' && refreshButton.current?.isConnected && !refreshButton.current.disabled) {
      refreshButton.current.focus({ preventScroll: true });
    } else if (target === 'read' && readButton.current?.isConnected && !readButton.current.disabled) {
      readButton.current.focus({ preventScroll: true });
    } else {
      loginRegion.current?.focus({ preventScroll: true });
    }
  }, [loginState.busy, loginState.status, loginState.error, loginState.notice]);

  const current = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => { current.current?.abort(); current.current = null; }, []);

  function clearConsents() {
    setAcceptHistory(false);
    setAcceptConfig(false);
    setAcceptCharges(false);
  }

  function resetSelection() {
    setSelectedProviders([]);
    setAutomaticProvider('');
    clearConsents();
  }

  async function read() {
    if (current.current || disabled || !secure) return;
    const controller = new AbortController();
    current.current = controller;
    setQuery('');
    resetSelection();
    setView('loading');
    try {
      const result = publicSnapshot(await post({ action: 'readProviders', authorize: true }, controller.signal));
      if (!controller.signal.aborted) setView(result);
    } catch (error) {
      if (!controller.signal.aborted) {
        resetSelection();
        setView(error instanceof AccountRequestError && [401, 403].includes(error.status) ? 'denied' : 'failed');
      }
    } finally {
      if (current.current === controller) current.current = null;
    }
  }

  function toggleProviders(providers: string[], checked: boolean) {
    if (!checked && providers.includes(automaticProvider)) setAutomaticProvider('');
    setSelectedProviders(prev => checked
      ? [...new Set([...prev, ...providers])].slice(0, MAX_NATIVE_LOGIN_PROVIDERS)
      : prev.filter(id => !providers.includes(id)));
    clearConsents();
  }

  async function authorizeDispatch() {
    if (disabled || !secure || savedEnabled === false || loginState.busy) return;
    if (!selectedProviders.length || selectedProviders.length > MAX_NATIVE_LOGIN_PROVIDERS) return;
    if (!acceptHistory || !acceptConfig || !acceptCharges) return;
    if (automaticProvider && !selectedProviders.includes(automaticProvider)) return;
    pendingFocus.current = 'refresh';
    const ok = await store.enable({
      action: 'enable',
      providers: selectedProviders,
      acceptNativeHistory: true,
      acceptNativeConfig: true,
      acceptChargesAndRetries: true,
      ...(automaticProvider ? { automaticProvider } : {}),
    });
    resetSelection();
    if (ok) {
      setView('idle');
      setQuery('');
    }
  }

  async function refreshLogin() {
    if (disabled || !secure || loginState.busy) return;
    pendingFocus.current = 'refresh';
    resetSelection();
    await store.refresh();
  }

  async function revokeLogin() {
    if (disabled || !secure || loginState.busy) return;
    pendingFocus.current = 'read';
    resetSelection();
    await store.revoke();
  }

  if (task) return <OpenCodeTextTask {...task} post={post} zh={zh} disabled={disabled || !secure}
    close={() => { restore.current = true; setTask(undefined); setView('idle'); setQuery(''); resetSelection(); }}/>;

  const snapshot = typeof view === 'object' ? view : undefined;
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
  const login = secure ? loginState.status : undefined;
  const canAuthorize = !disabled && secure && savedEnabled !== false && !loginState.busy &&
    selectedProviders.length >= 1 && selectedProviders.length <= MAX_NATIVE_LOGIN_PROVIDERS &&
    acceptHistory && acceptConfig && acceptCharges &&
    (!automaticProvider || selectedProviders.includes(automaticProvider));
  const hasAnyEligible = !!snapshot?.sources.some(source => classifyNativeSource(source).kind === 'eligible');
  const existingModelIds = new Set(statusModels?.filter(m => !nativeLoginModel(m)).map(m => m.id));

  return <section className="dtr-accounts dtr-providers" aria-label={text('OpenCode 供应商', 'OpenCode providers')}>
    <div className="dtr-native-login" ref={loginRegion} tabIndex={-1}>
      <div className="dtr-local-models-row">
        <strong>{text('使用 OpenCode 已登录的供应商', 'Use providers signed in to OpenCode')}</strong>
        {secure && <button type="button" ref={readButton} className={!login?.enabled ? 'dtr-primary' : 'dtr-link'}
          disabled={disabled || view === 'loading' || loginState.busy} onClick={read}>
          {view === 'loading' ? text('正在读取…', 'Reading…') : login?.enabled && view === 'idle' ? text('更改供应商', 'Change providers') : view === 'idle' ? text('授权读取一次', 'Allow one read')
            : ready ? text('再次授权读取', 'Allow another read') : text('授权并重试', 'Allow and retry')}
        </button>}
      </div>
      {!login?.enabled && <span>{text('先读取列表，再选择允许接收代码任务的供应商。登录和换号都在 OpenCode 中完成。',
        'Load the list, then choose which providers can receive code tasks. Sign in and switch accounts in OpenCode.')}</span>}

      {(!secure || view === 'denied' || loginState.error === 'denied') && <span role="alert" className="dtr-error">
        {text('请以所有者身份访问 DSH 自身提供的 HTTPS。使用 HTTP 时，DSH 必须只监听回环地址，并从本机通过回环地址访问。',
          'Open DSH as the owner over HTTPS served by DSH. For HTTP, DSH must listen only on loopback and you must connect from localhost.')}
      </span>}

      {loginState.busy && <span role="status">{loginState.activeAction === 'refresh'
        ? text('正在刷新原生登录授权模型…', 'Refreshing authorized native sign-in models…')
        : loginState.activeAction === 'revoke'
          ? text('正在撤销原生登录授权…', 'Revoking native sign-in authorization…')
          : loginState.activeAction === 'enable'
            ? text('正在授权原生登录派单…', 'Authorizing native sign-in dispatch…')
            : text('正在检查当前宿主原生登录授权…', 'Checking native sign-in authorization…')}</span>}

      {loginState.error === 'failed' && <span role="alert" className="dtr-error">
        {text('无法确认授权状态。请检查 OpenCode 连接后重新查询。',
          'Authorization status is unknown. Check the OpenCode connection and try again.')}
        <button type="button" className="dtr-link" disabled={disabled || !secure || loginState.busy} onClick={store.loadStatus}>
          {text('重新查询', 'Check status')}
        </button>
      </span>}

      {!loginState.busy && loginState.notice === 'revoked' && <span role="status" className="dtr-muted">
        {text('已撤销原生登录授权，使用该授权的在途任务已中止。',
          'Native sign-in authorization revoked and active tasks stopped.')}
      </span>}

      {login?.enabled && <div className="dtr-native-login-active">
        <div className="dtr-native-login-head">
          <div className="dtr-inline">
            <span className={`dtr-pill ${login.models.length ? 'dtr-pill-success' : 'dtr-pill-warn'}`}>
              {text('已授权原生登录', 'Native sign-in authorized')}
            </span>
            <span className="dtr-muted">{text('来源', 'Providers')}: <strong><bdi>{login.providers.join(zh ? '、' : ', ')}</bdi></strong></span>
          </div>
          <div className="dtr-controls">
            <button ref={refreshButton} type="button" disabled={disabled || !secure || loginState.busy} onClick={refreshLogin}>
              {text('刷新模型', 'Refresh models')}
            </button>
            <button type="button" className="dtr-danger-button" disabled={disabled || !secure || loginState.busy} onClick={revokeLogin}>
              {text('撤销授权', 'Revoke')}
            </button>
          </div>
        </div>
        <div className="dtr-native-login-meta">
          <span>{text('自动派单供应商', 'Automatic dispatch')}: <strong>
            {login.automaticProvider ? <bdi>{login.automaticProvider}</bdi> : text('未开启（仅手动或场景指定）', 'Off (explicit only)')}
          </strong></span>
          <span className="dtr-muted">{text('更改、刷新或撤销授权会中止任务，旧任务将无法续聊。已发请求仍可能计费。重启或停用后需重新授权。',
            'Changing, refreshing or revoking access stops running tasks and prevents resuming old ones. Sent requests may still cost money. Reauthorize after restart or disable.')}</span>
        </div>
        {login.models.length > 0 ? <details className="dtr-native-models">
          <summary>{text(`已授权候选模型 · ${login.models.length}`, `Authorized models · ${login.models.length}`)}</summary>
          <div className="dtr-local-models-list">
            {login.models.map((ref: string) => <div key={ref}>
              <bdi>{ref}</bdi>
              {' · '}
              <span className="dtr-muted">
                {text('原生登录 · 只读', 'Native sign-in · Read-only')}
                {existingModelIds.has(ref) && text(' · 保留已有同名绑定', ' · Existing binding kept')}
              </span>
            </div>)}
          </div>
        </details> : <span role="status" className="dtr-warning">
          {text('当前已授权来源暂无可用模型。请在 OpenCode 核对登录后点击「刷新模型」，或撤销授权。',
            'No models are currently available from the authorized sources. Check OpenCode sign-in and refresh, or revoke.')}
        </span>}
      </div>}
    </div>

    {view === 'failed' && <span role="alert" className="dtr-error">{text('服务不可用或未通过校验。请确认本机官方 Linux x64 OpenCode 2.5.1 服务已运行，再重试。',
      'Service unavailable or unverified. Check that the official Linux x64 OpenCode 2.5.1 service is running locally, then retry.')}</span>}
    <span role="status">{view === 'loading' ? text('正在核对本机服务。', 'Checking the local service.')
      : snapshot && !ready ? text('目录暂未就绪。请稍后重试，空列表不能说明是否已登录。',
        'Catalog not ready. Try again shortly. An empty list says nothing about sign-in.')
      : snapshot && text('已读取原生目录。', 'Native catalog loaded.')}</span>

    {!!snapshot?.sources.length && <>
      {!hasAnyEligible && <span className="dtr-muted">{text('当前目录没有可用于原生登录派单的 OAuth 或 API Key 来源（仅环境变量与未连接来源已排除）。',
        'No connected OAuth or API key providers are available for native sign-in dispatch (environment-only and disconnected sources are excluded).')}</span>}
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
        const viewOnly = text('仅查看', 'View only');
        const eligibility = classifyNativeSource(source);
        const isChecked = eligibility.kind === 'eligible' && eligibility.providers.every(p => selectedProviders.includes(p));
        const atLimit = eligibility.kind === 'eligible' && !isChecked &&
          selectedProviders.length + eligibility.providers.filter(p => !selectedProviders.includes(p)).length > MAX_NATIVE_LOGIN_PROVIDERS;
        return <div key={integration + (search ? '/search' : '')} className="dtr-provider-item">
          {eligibility.kind === 'eligible' ? <label className="dtr-provider-pick">
            <input type="checkbox" checked={isChecked}
              disabled={disabled || !secure || loginState.busy || savedEnabled === false || atLimit}
              onChange={e => toggleProviders(eligibility.providers, e.currentTarget.checked)} />
            <span>{text('授权用于只读派单', 'Authorize for read-only dispatch')} · <strong><bdi>{eligibility.providers.join(zh ? '、' : ', ')}</bdi></strong></span>
          </label> : <div className="dtr-provider-ineligible dtr-muted">
            {eligibility.kind === 'env-only' ? text(oauth || keys ? '混有环境变量，无法确认登录来源' : '仅环境变量 · 不可用于原生登录派单', 'Environment credentials cannot verify a saved sign-in')
              : eligibility.kind === 'disconnected' ? text('未连接 · 不可用于原生登录派单', 'Not connected · ineligible for native sign-in')
              : eligibility.kind === 'builtin-zen' ? text('内置 Zen 渠道 · 不在此授权', 'Built-in Zen · not authorized here')
               : text('暂无支持工具的文本模型', 'No enabled text models with tools')}
          </div>}
          <details open={search ? true : undefined}>
            <summary><strong><bdi>{integration}</bdi></strong> · {methods.length
              ? [text('OpenCode 已连接', 'Connected in OpenCode'), ...methods].join(' · ') : text('已发现', 'Discovered')}
              {' · '}{text('模型', 'Models')} {models.length}
              {(plan || google) && <> · {offers ? text(`单次文本 ${offers}`, `One-time text ${offers}`) : text('不支持单次文本', 'No one-time text')}</>}</summary>
            {plan && <div>{text('Google AI Plan（含 Ultra）使用套餐额度。请按完整模型 ID 派单，不会改用同名 Google API Key。',
              'Google AI Plan (including Ultra) uses your subscription. Dispatch by full model ID. A Google API key will not be substituted.')}</div>}
            {google && snapshot?.textEnabled && !!models.length && <div>{offers
              ? text('单次文本使用 OpenCode 当前的 Google API Key，不会改用同名的套餐模型。',
                'One-time text uses the current Google API key in OpenCode. It will never switch to a Plan model with the same name.')
              : googleHasOffers
                ? text('当前搜索结果仅可查看。清除搜索可查看其他可发送的模型。',
                  'These search results are view-only. Clear the search to see eligible models.')
              : keys && (oauth || env)
                ? text('此来源混用了多种连接，无法确认只用 API Key。请在 OpenCode 核对连接后重新授权读取。',
                  'Mixed connections prevent verification of API key use. Check connections in OpenCode, then authorize another read.')
                : text('当前列表没有可发送的模型。请在 OpenCode 核对内置 Google API Key 连接和模型设置后重新授权读取。',
                  'No eligible models here. Check the built-in Google API key connection and model settings in OpenCode, then authorize another read.')}</div>}
            {providers.some(id => id !== integration) && <div>{text('供应商', 'Providers')} · {providers.join(', ')}</div>}
            {!models.length && <div>{text('模型暂未就绪', 'Models not ready')}</div>}
            {models.map(m => <div key={m.ref}>
              <bdi>{m.ref}</bdi>
              <span>{[!m.enabled && text('已停用', 'Disabled'), m.text && text('文本', 'Text'),
                m.image && text('图片输入', 'Image input'), m.tools && text('工具', 'Tools'),
                m.reasoning && text('推理', 'Reasoning'), google && offers > 0 && !m.textOffer && viewOnly]
                .filter(Boolean).join(' · ') || text('能力未声明', 'Capabilities unspecified')}</span>
              {m.textOffer && <button type="button" className="dtr-link" disabled={disabled || !secure}
                aria-label={text('单次文本', 'One-time text') + ' · ' + m.ref}
                onClick={() => setTask({model:m.ref, offer:m.textOffer!})}>{text('单次文本', 'One-time text')}</button>}
            </div>)}
          </details>
        </div>;
      })}
    </div>}

    {!!snapshot && selectedProviders.length > 0 && <div className="dtr-native-consent">
      <strong>{text('确认原生登录只读派单授权', 'Confirm native sign-in read-only dispatch')}</strong>
      <span className="dtr-muted">{text('已选来源', 'Selected providers')}: <bdi>{selectedProviders.join(zh ? '、' : ', ')}</bdi></span>
      {savedEnabled === false && <span role="alert" className="dtr-warning">
        {text('请先启用并保存 OpenCode，再授权原生登录派单。', 'Enable and save OpenCode before authorizing native sign-in dispatch.')}
      </span>}
      <label className="dtr-field">
        {text('自动派单供应商（独立于免密自动开关，默认不开启）', 'Automatic dispatch provider (separate from keyless auto-routing, off by default)')}
        <OctopusSelect
          aria-label={text('自动派单供应商', 'Automatic dispatch provider')}
          disabled={disabled || !secure || loginState.busy || savedEnabled === false}
          searchable={false}
          value={automaticProvider}
          onChange={next => {
            setAutomaticProvider(next);
            clearConsents();
          }}
          options={[
            { value: '', label: text('不自动派单（仅手动或场景指定，默认）', 'None · explicit tasks & scenarios only (default)') },
            ...selectedProviders.map(p => ({ value: p, label: p })),
          ]}
        />
      </label>
      <label className="dtr-check-line">
        <input type="checkbox" checked={acceptHistory} disabled={disabled || !secure || loginState.busy || savedEnabled === false}
          onChange={e => setAcceptHistory(e.currentTarget.checked)} />
        <span>{text('我理解任务将使用 OpenCode 当前本机登录，原生会话或供应商可能留存历史记录。',
          'I understand tasks use the current OpenCode local sign-in and native sessions or providers may retain history.')}</span>
      </label>
      <label className="dtr-check-line">
        <input type="checkbox" checked={acceptConfig} disabled={disabled || !secure || loginState.busy || savedEnabled === false}
          onChange={e => setAcceptConfig(e.currentTarget.checked)} />
        <span>{text('我允许 OpenCode 在受限配置下读取项目副本，将所需代码发给所选供应商。此授权不包含写入或共享 DSH 工具。',
          'Allow OpenCode to read a restricted project copy and send relevant code to these providers. This does not allow writes or shared DSH tools.')}</span>
      </label>
      <label className="dtr-check-line">
        <input type="checkbox" checked={acceptCharges} disabled={disabled || !secure || loginState.busy || savedEnabled === false}
          onChange={e => setAcceptCharges(e.currentTarget.checked)} />
        <span>{text('我接受所选供应商可能按其规则计费，且 OpenCode 遇限流时可能自动重试并产生多次费用。',
          'I accept provider charges may apply and OpenCode automatic retries on rate limits may incur multiple charges.')}</span>
      </label>
      <div className="dtr-controls">
        <button type="button" disabled={disabled || loginState.busy} onClick={resetSelection}>
          {text('取消选择', 'Clear selection')}
        </button>
        <button type="button" className="dtr-primary" disabled={!canAuthorize} onClick={authorizeDispatch}>
          {loginState.busy && loginState.activeAction === 'enable'
            ? text('正在授权…', 'Authorizing…')
            : text('授权只读派单', 'Authorize read-only dispatch')}
        </button>
      </div>
    </div>}

    {snapshot?.textEnabled === false
      ? <span role="status" className="dtr-muted dtr-native-text-secondary">{text('当前仅可查看。要使用支持的内置 API Key 模型，请启用并保存 OpenCode，再重新读取目录。',
        'View only. Enable and save OpenCode, then read the catalog again to use eligible built-in API key models.')}</span>
      : snapshot && <span className="dtr-muted dtr-native-text-secondary">{text(`只发文字？${names} 的部分 API Key 模型支持单次文本，不读取项目。`,
         `For text only, eligible ${names} API key models can send one message without reading your project.`)}</span>}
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
