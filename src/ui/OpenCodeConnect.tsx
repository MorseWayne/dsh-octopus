import * as React from 'react';
import type {
  OpenCodeAuthAction,
  OpenCodeCredentialSummary,
  OpenCodeIntegrationSummary,
  OpenCodeOAuthAttempt,
  OpenCodeOAuthStatus,
} from '../core/opencode-providers.ts';
import { OctopusSelect } from './OctopusSelect.tsx';

interface Props {
  zh: boolean;
  disabled: boolean;
  post: (action: OpenCodeAuthAction, signal: AbortSignal) => Promise<unknown>;
  onChanged(): void;
}

export function OpenCodeConnect({ zh, disabled, post, onChanged }: Props) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const [open, setOpen] = React.useState(false);
  const [integrations, setIntegrations] = React.useState<OpenCodeIntegrationSummary[]>([]);
  const [credentials, setCredentials] = React.useState<OpenCodeCredentialSummary[]>([]);
  const [loadingList, setLoadingList] = React.useState(false);
  const [selectedId, setSelectedId] = React.useState<string>('');
  const [methodIdx, setMethodIdx] = React.useState(0);
  const [apiKey, setApiKey] = React.useState('');
  const [label, setLabel] = React.useState('');
  const [oauth, setOauth] = React.useState<OpenCodeOAuthAttempt & { integrationID: string }>();
  const [oauthCode, setOauthCode] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState('');
  const [error, setError] = React.useState('');
  const active = React.useRef<AbortController | null>(null);

  const loadCredentials = React.useCallback(async () => {
    const controller = new AbortController();
    try {
      const res = await post({ action: 'listCredentials' }, controller.signal) as { credentials?: OpenCodeCredentialSummary[] };
      if (!controller.signal.aborted && Array.isArray(res?.credentials)) {
        setCredentials(res.credentials);
      }
    } catch { /* ignore when service unavailable */ }
  }, [post]);

  async function openPicker() {
    if (disabled || loadingList) return;
    setOpen(true);
    setError('');
    setNotice('');
    void loadCredentials();
    if (integrations.length > 0) return;
    setLoadingList(true);
    const controller = new AbortController();
    active.current = controller;
    try {
      const res = await post({ action: 'listIntegrations' }, controller.signal) as { integrations?: OpenCodeIntegrationSummary[] };
      if (!controller.signal.aborted && Array.isArray(res?.integrations)) {
        setIntegrations(res.integrations);
        if (res.integrations.length && !selectedId) {
          setSelectedId(res.integrations[0]!.id);
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        setError(text('无法读取 OpenCode 供应商列表，请先确认 OpenCode 服务可用。', 'Could not load OpenCode integrations. Check the OpenCode service.'));
      }
    } finally {
      if (active.current === controller) active.current = null;
      setLoadingList(false);
    }
  }

  // Poll pending OAuth attempt with expiry and consecutive-error bounds.
  React.useEffect(() => {
    if (!oauth) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveErrors = 0;
    const poll = async () => {
      if (controller.signal.aborted) return;
      if (oauth.expiresAt && Date.now() >= oauth.expiresAt) {
        setOauth(undefined);
        setError(text('OAuth 授权已超时过期，请重试。', 'OAuth sign-in expired. Try again.'));
        return;
      }
      try {
        const res = await post({
          action: 'oauthStatus',
          integrationID: oauth.integrationID,
          attemptID: oauth.attemptID,
        }, controller.signal) as OpenCodeOAuthStatus;
        if (controller.signal.aborted) return;
        consecutiveErrors = 0;
        if (res.status === 'complete') {
          setOauth(undefined);
          setOauthCode('');
          setOpen(false);
          setNotice(text('已完成 OpenCode 供应商 OAuth 授权。', 'Connected OpenCode provider via OAuth.'));
          void loadCredentials();
          onChanged();
          return;
        }
        if (res.status === 'failed' || res.status === 'expired') {
          setOauth(undefined);
          setError(res.message || text('OAuth 授权失败或已过期，请重试。', 'OAuth sign-in failed or expired. Try again.'));
          return;
        }
        timer = setTimeout(poll, 2000);
      } catch {
        if (controller.signal.aborted) return;
        consecutiveErrors++;
        if (consecutiveErrors >= 5) {
          setOauth(undefined);
          setError(text('查询 OAuth 授权状态持续失败，请刷新或重新发起授权。', 'Lost OAuth status polling connection. Refresh or start sign-in again.'));
          return;
        }
        timer = setTimeout(poll, 3000);
      }
    };
    timer = setTimeout(poll, 1500);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [oauth, post, loadCredentials, onChanged, zh]);

  const selected = integrations.find(item => item.id === selectedId) ?? integrations[0];
  const interactiveMethods = selected?.methods.filter(m => m.type === 'key' || m.type === 'oauth') ?? [];
  const chosenMethod = interactiveMethods[methodIdx] ?? interactiveMethods[0];

  async function submitKey(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || !apiKey.trim() || busy || disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    const controller = new AbortController();
    try {
      await post({
        action: 'connectKey',
        integrationID: selected.id,
        key: apiKey.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
      }, controller.signal);
      setApiKey('');
      setLabel('');
      setOpen(false);
      setNotice(text(`已连接 ${selected.name}。`, `Connected ${selected.name}.`));
      void loadCredentials();
      onChanged();
    } catch {
      setError(text('保存 API Key 失败，请检查密钥是否有效后重试。', 'Could not connect with API key. Verify the key and retry.'));
    } finally {
      setBusy(false);
    }
  }

  async function beginOAuth() {
    if (!selected || chosenMethod?.type !== 'oauth' || busy || disabled) return;
    setBusy(true);
    setError('');
    setNotice('');
    const controller = new AbortController();
    try {
      const attempt = await post({
        action: 'oauthStart',
        integrationID: selected.id,
        methodID: chosenMethod.id,
        ...(label.trim() ? { label: label.trim() } : {}),
      }, controller.signal) as OpenCodeOAuthAttempt;
      setOauth({ ...attempt, integrationID: selected.id });
    } catch {
      setError(text('发起 OAuth 授权失败，请重试。', 'Could not start OAuth sign-in. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  async function submitOAuthCode(event: React.FormEvent) {
    event.preventDefault();
    if (!oauth || !oauthCode.trim() || busy || disabled) return;
    setBusy(true);
    setError('');
    const controller = new AbortController();
    try {
      await post({
        action: 'oauthComplete',
        integrationID: oauth.integrationID,
        attemptID: oauth.attemptID,
        code: oauthCode.trim(),
      }, controller.signal);
      setOauthCode('');
      if (oauth.mode === 'code' || oauth.paste) {
        setOauth(undefined);
        setOpen(false);
        setNotice(text('已完成 OpenCode 供应商 OAuth 授权。', 'Connected OpenCode provider via OAuth.'));
        void loadCredentials();
        onChanged();
      }
    } catch {
      setError(text('提交授权码失败，请核对后重试。', 'Could not complete OAuth code. Verify and retry.'));
    } finally {
      setBusy(false);
    }
  }

  async function cancelOAuth() {
    if (!oauth) return;
    const current = oauth;
    setOauth(undefined);
    setOauthCode('');
    try {
      await post({ action: 'oauthCancel', integrationID: current.integrationID, attemptID: current.attemptID }, new AbortController().signal);
    } catch { /* ignore */ }
    setNotice(text('已取消 OAuth 授权。', 'OAuth sign-in cancelled.'));
  }

  async function activateCred(id: string) {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      await post({ action: 'activateCredential', credentialID: id }, new AbortController().signal);
      await loadCredentials();
      onChanged();
    } catch {
      setError(text('切换凭据失败。', 'Could not activate credential.'));
    } finally {
      setBusy(false);
    }
  }

  async function removeCred(id: string) {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      await post({ action: 'removeCredential', credentialID: id }, new AbortController().signal);
      await loadCredentials();
      onChanged();
    } catch {
      setError(text('移除凭据失败。', 'Could not remove credential.'));
    } finally {
      setBusy(false);
    }
  }

  return <div className="dtr-stack" style={{ marginTop: '8px' }}>
    <div className="dtr-controls">
      <button type="button" className="dtr-primary" disabled={disabled || loadingList || busy}
        onClick={() => open ? (void cancelOAuth(), setOpen(false)) : void openPicker()}>
        {open ? text('收起连接面板', 'Close connect panel') : text('+ 连接 OpenCode 供应商', '+ Connect provider')}
      </button>
    </div>

    {credentials.length > 0 && <div className="dtr-stack" aria-label={text('已保存凭据', 'Saved credentials')}>
      <span className="dtr-muted">{text(`已保存凭据（${credentials.length}）`, `Saved credentials (${credentials.length})`)}</span>
      {credentials.map(cred => (
        <div key={cred.id} className="dtr-local-models-row">
          <span>
            <strong>{cred.integrationID}</strong> · {cred.label} ({cred.type})
            {cred.active && <span className="dtr-pill dtr-pill-success" style={{ marginLeft: '6px' }}>{text('当前激活', 'Active')}</span>}
          </span>
          <div className="dtr-controls">
            {!cred.active && <button type="button" className="dtr-link" disabled={disabled || busy} onClick={() => void activateCred(cred.id)}>
              {text('设为激活', 'Activate')}
            </button>}
            <button type="button" className="dtr-link" disabled={disabled || busy} onClick={() => void removeCred(cred.id)}>
              {text('移除', 'Remove')}
            </button>
          </div>
        </div>
      ))}
    </div>}

    {open && <div className="dtr-card dtr-stack" role="region" aria-label={text('连接供应商', 'Connect OpenCode provider')}>
      {loadingList ? <span className="dtr-muted">{text('正在加载 OpenCode 支持的供应商…', 'Loading OpenCode integrations…')}</span>
        : oauth ? <div className="dtr-stack">
          <strong>{text(`正在授权 ${oauth.integrationID}`, `Authorizing ${oauth.integrationID}`)}</strong>
          <a href={oauth.url} target="_blank" rel="noopener noreferrer">{text('打开授权页面', 'Open authorization page')}</a>
          {oauth.instructions && <span className="dtr-muted">{oauth.instructions}</span>}
          {(oauth.mode === 'code' || oauth.paste) && <form className="dtr-stack" onSubmit={submitOAuthCode}>
            <label className="dtr-field">
              {oauth.paste ? text('粘贴浏览器回调 URL', 'Paste browser redirect URL') : text('输入授权码', 'Enter authorization code')}
              <input type="text" autoComplete="off" value={oauthCode} disabled={busy || disabled}
                onChange={e => setOauthCode(e.currentTarget.value)} />
            </label>
            <div className="dtr-controls">
              <button type="submit" className="dtr-primary" disabled={busy || disabled || !oauthCode.trim()}>
                {text('提交完成授权', 'Complete authorization')}
              </button>
            </div>
          </form>}
          <div className="dtr-controls">
            <button type="button" onClick={() => void cancelOAuth()}>{text('取消授权', 'Cancel')}</button>
          </div>
        </div>
        : <>
          <div className="dtr-field">
            <span>{text('选择供应商', 'Select provider')}</span>
            <OctopusSelect
              value={selected?.id ?? ''}
              searchable={true}
              variant="form"
              disabled={disabled || busy || integrations.length === 0}
              searchPlaceholder={text('搜索 openai / anthropic / google / deepseek…', 'Search openai / anthropic / google / deepseek…')}
              placeholder={text('选择供应商…', 'Select provider…')}
              emptyText={text('没有匹配的供应商', 'No matching providers')}
              options={integrations.map(item => ({
                value: item.id,
                label: `${item.name} (${item.id})`,
                detail: item.connected ? text('已连接', 'connected') : undefined,
              }))}
              onChange={value => { setSelectedId(value); setMethodIdx(0); setError(''); }}
            />
          </div>
          {interactiveMethods.length > 1 && <div className="dtr-controls">
            {interactiveMethods.map((m, i) => (
              <button key={i} type="button" className={i === methodIdx ? 'dtr-primary' : undefined}
                onClick={() => setMethodIdx(i)}>
                {m.type === 'oauth' ? (m.label || 'OAuth') : (m.label || 'API Key')}
              </button>
            ))}
          </div>}
          {chosenMethod?.type === 'key' && <form className="dtr-stack" onSubmit={submitKey}>
            <label className="dtr-field">
              {text('API Key', 'API Key')}
              <input type="password" autoComplete="off" value={apiKey} disabled={busy || disabled}
                placeholder="sk-..." onChange={e => setApiKey(e.currentTarget.value)} />
            </label>
            <label className="dtr-field">
              {text('备注标签（可选）', 'Label (optional)')}
              <input type="text" maxLength={64} value={label} disabled={busy || disabled}
                onChange={e => setLabel(e.currentTarget.value)} />
            </label>
            <div className="dtr-controls">
              <button type="submit" className="dtr-primary" disabled={busy || disabled || !apiKey.trim()}>
                {busy ? text('连接中…', 'Connecting…') : text('保存并连接', 'Save & connect')}
              </button>
            </div>
          </form>}
          {chosenMethod?.type === 'oauth' && <div className="dtr-stack">
            <label className="dtr-field">
              {text('备注标签（可选）', 'Label (optional)')}
              <input type="text" maxLength={64} value={label} disabled={busy || disabled}
                onChange={e => setLabel(e.currentTarget.value)} />
            </label>
            <div className="dtr-controls">
              <button type="button" className="dtr-primary" disabled={busy || disabled} onClick={() => void beginOAuth()}>
                {busy ? text('发起中…', 'Starting…') : text(`开始 ${chosenMethod.label} 授权`, `Start ${chosenMethod.label}`)}
              </button>
            </div>
          </div>}
        </>}
    </div>}

    {notice && <span role="status" className="dtr-muted">{notice}</span>}
    {error && <span role="alert" className="dtr-error">{error}</span>}
  </div>;
}
