import * as React from 'react';
import {
  isCodexOAuthUrl,
  isCodexVerificationUrl,
  type CodexDeviceLogin,
  type CodexLoginMethod,
  type CodexLoginStart,
  type CodexLoginStatus,
  type CodexOAuthLogin,
} from '../core/local-agent-accounts.ts';
import { AccountRequestError, codexLoginHint, deviceRequest, type CodexLoginBlock } from './account-client.ts';

type Result = Exclude<CodexLoginStatus, 'pending'>;

// Only the explicit sign-in flow owns the short-lived code/OAuth session and polling request.
export function CodexAccounts({
  zh,
  disabled,
  target = 'managed',
  method = 'deviceCode',
  autoStart = false,
  onFinish,
}: {
  zh: boolean;
  disabled: boolean;
  target?: 'managed' | 'isolated';
  method?: CodexLoginMethod;
  autoStart?: boolean;
  onFinish(result: Result, reason?: CodexLoginBlock): void;
}) {
  const [device, setDevice] = React.useState<CodexDeviceLogin>();
  const [oauth, setOAuth] = React.useState<CodexOAuthLogin>();
  const [callbackUrl, setCallbackUrl] = React.useState('');
  const [submittingCallback, setSubmittingCallback] = React.useState(false);
  const [callbackError, setCallbackError] = React.useState('');
  const [waiting, setWaiting] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const [copied, setCopied] = React.useState<'' | 'url' | 'code'>('');
  const active = React.useRef<AbortController | null>(null);
  const pending = React.useRef<string | null>(null);
  const finish = React.useRef(onFinish);
  const mounted = React.useRef(false);
  const startedOnce = React.useRef(false);
  finish.current = onFinish;

  function stop() {
    active.current?.abort();
    active.current = null;
    const operationId = pending.current;
    pending.current = null;
    if (operationId) return deviceRequest({ action: 'cancel', operationId });
  }

  React.useEffect(() => {
    mounted.current = true;
    if (autoStart && !startedOnce.current && !disabled) {
      startedOnce.current = true;
      void start();
    }
    return () => { mounted.current = false; void stop()?.catch(() => {}); };
  }, []);

  async function copyText(kind: 'url' | 'code', value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(kind);
      setTimeout(() => setCopied(prev => (prev === kind ? '' : prev)), 2000);
    } catch { /* clipboard unavailable */ }
  }

  async function start() {
    if (active.current || disabled) return;
    const controller = new AbortController();
    active.current = controller;
    setWaiting(true);
    setCallbackError('');
    try {
      const data: CodexLoginStart = await deviceRequest({
        action: 'start',
        ...(target !== 'managed' && { target }),
        ...(method !== 'deviceCode' && { method }),
      }, controller.signal);
      if (typeof data?.operationId !== 'string' || !/^[a-f0-9]{32}$/.test(data.operationId)) throw new Error();
      if (controller.signal.aborted) {
        void deviceRequest({ action: 'cancel', operationId: data.operationId }).catch(() => {});
        return;
      }
      pending.current = data.operationId;
      if (!Number.isFinite(data.expiresAt)) throw new Error();
      if (data.method === 'oauth') {
        if (!isCodexOAuthUrl(data.authUrl) || typeof data.redirectUri !== 'string') throw new Error();
        setOAuth(data);
      } else {
        const { operationId, userCode, verificationUrl, expiresAt } = data;
        if (!isCodexVerificationUrl(verificationUrl) || typeof userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/.test(userCode)) {
          throw new Error();
        }
        setDevice({ operationId, verificationUrl, userCode, expiresAt });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        void stop()?.catch(() => {});
        finish.current('failed', error instanceof AccountRequestError ? error.loginBlock : undefined);
      }
    }
  }

  const activeSession = oauth ?? device;
  React.useEffect(() => {
    if (!activeSession) return;
    const { operationId, expiresAt } = activeSession;
    const signal = active.current?.signal;
    if (!signal) return;
    function end(result: Result, cancelRemote = false) {
      if (signal?.aborted || pending.current !== operationId) return;
      if (!cancelRemote) pending.current = null;
      void stop()?.catch(() => {});
      finish.current(result);
    }
    async function poll() {
      if (signal?.aborted) return;
      try {
        const { status } = await deviceRequest({ action: 'status', operationId }, signal);
        if (signal?.aborted) return;
        if (status === 'pending') timer = setTimeout(poll, 2000);
        else end(status === 'succeeded' || status === 'cancelled' || status === 'expired' ? status : 'failed');
      } catch { end('failed', true); }
    }
    let timer = setTimeout(poll, 1000);
    const expiry = setTimeout(() => end('expired', true), Math.max(0, Math.min(expiresAt - Date.now(), 300_000)));
    return () => { clearTimeout(timer); clearTimeout(expiry); };
  }, [activeSession]);

  async function submitCallback(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = callbackUrl.trim();
    if (!oauth || !trimmed || submittingCallback || disabled) return;
    setSubmittingCallback(true);
    setCallbackError('');
    try {
      const result = await deviceRequest({
        action: 'completeCallback',
        operationId: oauth.operationId,
        callbackUrl: trimmed,
      }, active.current?.signal);
      if (result?.status === 'succeeded') {
        pending.current = null;
        void stop()?.catch(() => {});
        finish.current('succeeded');
      } else if (result?.status && result.status !== 'pending') {
        pending.current = null;
        void stop()?.catch(() => {});
        finish.current(result.status === 'expired' || result.status === 'cancelled' ? result.status : 'failed');
      } else {
        setCallbackUrl('');
      }
    } catch (error) {
      const reason = error instanceof AccountRequestError ? error.loginBlock : undefined;
      setCallbackError(reason ? codexLoginHint(reason, zh)
        : zh ? '提交回调链接失败，请确认链接完整后重试。' : 'Could not complete OAuth callback. Verify the pasted URL and retry.');
    } finally {
      if (mounted.current) setSubmittingCallback(false);
    }
  }

  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    const request = stop();
    setDevice(undefined);
    setOAuth(undefined);
    setCallbackUrl('');
    setCallbackError('');
    try {
      const result = await request;
      if (mounted.current) finish.current(result && result.status !== 'cancelled' ? 'failed' : 'cancelled');
    } catch { if (mounted.current) finish.current('failed'); }
  }

  return <>
    {oauth ? <div className="dtr-stack">
      <div className="dtr-controls">
        <a href={oauth.authUrl} target="_blank" rel="noopener noreferrer" className="dtr-primary">
          {zh ? '打开 OpenAI 登录页' : 'Open OpenAI sign-in'}
        </a>
        <button type="button" onClick={() => void copyText('url', oauth.authUrl)}>
          {copied === 'url' ? (zh ? '已复制链接' : 'Link copied') : (zh ? '复制授权链接' : 'Copy link')}
        </button>
      </div>
      <span className="dtr-muted">
        {zh
          ? '本机访问或已转发 1455 端口时，授权后会自动完成。若通过 SSH 仅转发了 DSH 端口，浏览器跳到 127.0.0.1 打不开页面时，把地址栏里的完整回调链接粘贴到下方提交即可。'
          : 'Completes automatically on localhost or when port 1455 is forwarded. Over remote SSH forwarding, if the browser fails to open 127.0.0.1 after sign-in, paste the full redirect URL from the address bar below.'}
      </span>
      <form className="dtr-stack" onSubmit={submitCallback}>
        <label className="dtr-field">
          {zh ? '粘贴浏览器回调链接（远程/SSH 环境使用）' : 'Paste browser callback URL (for remote/SSH access)'}
          <input
            type="text"
            autoComplete="off"
            value={callbackUrl}
            disabled={submittingCallback || disabled}
            placeholder={`${oauth.redirectUri}?code=...&state=...`}
            onChange={e => setCallbackUrl(e.currentTarget.value)}
          />
        </label>
        <div className="dtr-controls">
          <button type="submit" className="dtr-primary" disabled={submittingCallback || disabled || !callbackUrl.trim()}>
            {submittingCallback ? (zh ? '正在验证回调…' : 'Completing…') : (zh ? '提交回调完成登录' : 'Complete OAuth callback')}
          </button>
        </div>
      </form>
      {callbackError && <span role="alert" className="dtr-error">{callbackError}</span>}
    </div> : device ? <>
      <div className="dtr-controls">
        <a href={device.verificationUrl} target="_blank" rel="noopener noreferrer" className="dtr-primary">
          {zh ? '打开 OpenAI 登录页' : 'Open OpenAI sign-in'}
        </a>
        <button type="button" onClick={() => void copyText('url', device.verificationUrl)}>
          {copied === 'url' ? (zh ? '已复制链接' : 'Link copied') : (zh ? '复制链接' : 'Copy link')}
        </button>
        <button type="button" onClick={() => void copyText('code', device.userCode)}>
          {copied === 'code' ? (zh ? '已复制设备码' : 'Code copied') : (zh ? '复制设备码' : 'Copy code')}
        </button>
      </div>
      <code className="dtr-muted" style={{ fontSize: '12px', wordBreak: 'break-all' }}>{device.verificationUrl}</code>
      <span>{zh ? '在任意浏览器打开上方链接并输入设备码即可完成授权（支持远程/SSH 端口转发，无需本地回调端口）。请勿分享设备码，关闭此区会取消登录。'
        : 'Open the link above in any browser and enter the device code (works over remote/SSH forwarding without a local callback port). Keep it private; closing this section cancels sign-in.'}</span>
      <strong className="dtr-device-code">{device.userCode}</strong>
    </> : <span role="status">{cancelling ? (zh ? '正在取消…' : 'Cancelling…')
      : waiting ? (method === 'oauth' ? (zh ? '正在生成 OAuth 授权链接…' : 'Preparing OpenAI OAuth link…') : (zh ? '正在请求设备码…' : 'Requesting a device code…'))
      : (zh ? '在 OpenAI 完成登录后，新账号可参与派单。凭据由 Codex 独立保存，本机登录不变。'
        : 'Sign in with OpenAI to make this account available for new tasks. Codex stores its credentials separately. Your CLI login stays unchanged.')}</span>}
    <div className="dtr-controls">
      <button type="button" disabled={cancelling} onClick={cancel}>{zh ? '取消登录' : 'Cancel sign-in'}</button>
      {!waiting && <button type="button" className="dtr-primary" disabled={disabled} onClick={start}>
        {method === 'oauth' ? (zh ? '获取授权链接' : 'Get OAuth link') : (zh ? '获取设备码' : 'Get device code')}
      </button>}
    </div>
  </>;
}
