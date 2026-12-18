import * as React from 'react';
import type { CodexActiveLogin, CodexIsolatedAuthStatus, CodexLoginMethod } from '../core/local-agent-accounts.ts';
import {
  AccountRequestError,
  codexIsolatedApiKey,
  codexIsolatedLogout,
  codexIsolatedStatus,
  codexLoginHint,
} from './account-client.ts';
import { CodexAccounts } from './CodexAccounts.tsx';

export function CodexIsolatedAuth({
  zh,
  disabled,
  savedEnabled,
  hasCommand,
  activeLogin,
  onActiveChange,
  refreshing = false,
  refresh,
}: {
  zh: boolean;
  disabled: boolean;
  savedEnabled: boolean;
  hasCommand: boolean;
  activeLogin?: CodexActiveLogin | null | undefined;
  onActiveChange?: ((active: CodexActiveLogin | null) => void) | undefined;
  refreshing?: boolean | undefined;
  refresh(): void | Promise<void>;
}) {
  const text = (cn: string, en: string) => (zh ? cn : en);
  const [info, setInfo] = React.useState<CodexIsolatedAuthStatus>();
  const [mode, setMode] = React.useState<'idle' | 'oauth' | 'device' | 'apiKey'>('idle');
  const [apiKey, setApiKey] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [refreshingStatus, setRefreshingStatus] = React.useState(false);
  const [notice, setNotice] = React.useState<{ kind: 'success' | 'info'; message: string }>();
  const [error, setError] = React.useState('');
  const active = React.useRef<AbortController | null>(null);
  const mounted = React.useRef(false);

  const load = React.useCallback(async () => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    try {
      const next = await codexIsolatedStatus(controller.signal);
      if (!controller.signal.aborted) {
        setInfo(next);
        setError('');
      }
    } catch {
      if (!controller.signal.aborted) setInfo(undefined);
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, []);

  React.useEffect(() => {
    mounted.current = true;
    if (savedEnabled) void load();
    return () => {
      mounted.current = false;
      active.current?.abort();
      active.current = null;
    };
  }, [savedEnabled, load]);

  function triggerRefresh() {
    setRefreshingStatus(true);
    void Promise.resolve(refresh()).finally(() => {
      if (mounted.current) setRefreshingStatus(false);
    });
  }

  async function saveKey(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed || busy || disabled) return;
    setBusy(true);
    setError('');
    setNotice(undefined);
    try {
      const next = await codexIsolatedApiKey(trimmed);
      setInfo(next);
      setApiKey('');
      setMode('idle');
      setNotice({ kind: 'success', message: text('已保存独立目录 API Key。', 'Saved API key to the isolated Codex home.') });
      triggerRefresh();
    } catch (err) {
      const block = err instanceof AccountRequestError ? err.loginBlock : undefined;
      setError(block ? codexLoginHint(block, zh) : text('保存 API Key 失败，请重试。', 'Could not save API key. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    if (busy || disabled) return;
    setBusy(true);
    setError('');
    setNotice(undefined);
    try {
      const next = await codexIsolatedLogout();
      setInfo(next);
      setNotice({ kind: 'info', message: text('已退出独立目录登录。', 'Signed out of the isolated Codex home.') });
      triggerRefresh();
    } catch {
      setError(text('退出登录失败，请重试。', 'Could not sign out. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  const slotTakenByOther = Boolean(activeLogin && activeLogin.target !== 'isolated');
  const resumedActive = activeLogin?.target === 'isolated' ? activeLogin : undefined;
  const showCodexLogin = mode === 'oauth' || mode === 'device' || (mode === 'idle' && Boolean(resumedActive));
  const loginMethod: CodexLoginMethod = mode === 'oauth'
    ? 'oauth'
    : mode === 'device'
      ? 'deviceCode'
      : (resumedActive?.method ?? 'oauth');
  const canSignIn = savedEnabled && hasCommand && !disabled;
  const authLabel = !info
    ? text('状态读取中…', 'Checking…')
    : info.signedIn
      ? info.authMode === 'apiKey'
        ? text('已保存 API Key', 'API key saved')
        : info.authMode === 'chatgpt'
          ? text('已保存 ChatGPT 登录凭据', 'ChatGPT credentials saved')
          : text('已保存登录信息', 'Sign-in details saved')
      : text('未登录', 'Not signed in');
  const isRefreshingCodex = refreshingStatus || refreshing;

  return <div className="dtr-accounts" aria-label={text('Codex 独立目录认证', 'Isolated Codex authentication')}>
    <div className="dtr-local-models-row">
      <strong>{text('独立目录认证', 'Isolated Codex Home')}</strong>
      <span className="dtr-muted">{authLabel}</span>
    </div>
    {info?.home && <code className="dtr-muted" style={{ fontSize: '12px', wordBreak: 'break-all' }}>{info.home}</code>}
    {showCodexLogin ? <CodexAccounts
      key={loginMethod}
      zh={zh}
      disabled={!canSignIn || busy}
      target="isolated"
      method={loginMethod}
      autoStart={mode === 'oauth' || mode === 'device'}
      initialActive={resumedActive}
      onActiveChange={onActiveChange}
      onFinish={(result, reason) => {
        setMode('idle');
        if (result === 'succeeded') {
          setError('');
          setNotice({ kind: 'success', message: text('已完成独立目录登录。', 'Signed in to the isolated Codex home.') });
          void load();
          triggerRefresh();
        } else if (result === 'cancelled') {
          setNotice({ kind: 'info', message: text('已取消登录。', 'Sign-in cancelled.') });
        } else {
          setError(reason ? codexLoginHint(reason, zh)
            : result === 'expired' ? text('登录会话已过期，请重试。', 'Sign-in session expired. Try again.')
              : text('登录未完成，请重试。', 'Sign-in did not complete. Try again.'));
        }
      }}
    /> : mode === 'apiKey' ? <form className="dtr-stack" onSubmit={saveKey}>
      <label className="dtr-field">
        {text('OpenAI / 兼容 API Key（仅保存在独立目录 auth.json）', 'OpenAI / compatible API key (stored only in isolated auth.json)')}
        <input type="password" autoComplete="off" value={apiKey} disabled={busy || disabled}
          placeholder="sk-..." onChange={e => setApiKey(e.currentTarget.value)} />
      </label>
      <div className="dtr-controls">
        <button type="button" disabled={busy} onClick={() => { setMode('idle'); setApiKey(''); }}>{text('取消', 'Cancel')}</button>
        <button type="submit" className="dtr-primary" disabled={busy || disabled || !apiKey.trim()}>
          {busy ? text('保存中…', 'Saving…') : text('保存密钥', 'Save key')}
        </button>
      </div>
    </form> : <>
      <div className="dtr-controls">
        <button type="button" className="dtr-primary" disabled={!canSignIn || busy || slotTakenByOther} onClick={() => { setError(''); setNotice(undefined); setMode('oauth'); }}>
          {text('OpenAI 网页登录（OAuth）', 'Sign in with OpenAI (OAuth)')}
        </button>
        <button type="button" disabled={!canSignIn || busy || slotTakenByOther} onClick={() => { setError(''); setNotice(undefined); setMode('device'); }}>
          {text('设备码登录', 'Device code')}
        </button>
        <button type="button" disabled={!canSignIn || busy} onClick={() => { setError(''); setNotice(undefined); setMode('apiKey'); }}>
          {text('输入 API Key', 'Use API key')}
        </button>
        {info?.signedIn && <button type="button" disabled={disabled || busy} onClick={logout}>
          {text('退出登录', 'Sign out')}
        </button>}
      </div>
      {slotTakenByOther && (
        <span role="status" className="dtr-muted">
          {text('受管账号正在进行登录，请先完成或取消后再启动独立目录登录。', 'A managed account sign-in is in progress. Finish or cancel it before starting an isolated sign-in.')}
        </span>
      )}
    </>}
    {notice && (notice.kind === 'success' ? (
      <div role="status" className="dtr-auth-callout dtr-auth-callout-success">
        <span>{notice.message}</span>
        {isRefreshingCodex && (
          <span className="dtr-muted">{text('正在刷新 Codex 状态与模型目录…', 'Refreshing Codex status and models…')}</span>
        )}
      </div>
    ) : (
      <span role="status" className="dtr-muted">{notice.message}</span>
    ))}
    {error && <span role="alert" className="dtr-error">{error}</span>}
  </div>;
}
