import * as React from 'react';
import {
  isCodexOAuthUrl,
  isCodexVerificationUrl,
  type CodexActiveLogin,
  type CodexDeviceLogin,
  type CodexLoginMethod,
  type CodexLoginPhase,
  type CodexLoginStart,
  type CodexLoginStatus,
  type CodexLoginTarget,
  type CodexOAuthLogin,
} from '../core/local-agent-accounts.ts';
import {
  AccountRequestError,
  codexCancelLogin,
  codexCompleteCallback,
  codexLoginHint,
  codexLoginStatus,
  deviceRequest,
  type CodexLoginBlock,
} from './account-client.ts';

type Result = Exclude<CodexLoginStatus, 'pending'>;
type ActivePhase = Exclude<CodexLoginPhase, 'completed'>;

// Only the explicit sign-in flow owns the short-lived code/OAuth session and polling request.
export function CodexAccounts({
  zh,
  disabled,
  target = 'managed',
  method = 'deviceCode',
  autoStart = false,
  initialActive,
  onActiveChange,
  onFinish,
}: {
  zh: boolean;
  disabled: boolean;
  target?: CodexLoginTarget;
  method?: CodexLoginMethod;
  autoStart?: boolean;
  initialActive?: CodexActiveLogin | undefined;
  onActiveChange?: ((active: CodexActiveLogin | null) => void) | undefined;
  onFinish(result: Result, reason?: CodexLoginBlock): void;
}) {
  const [device, setDevice] = React.useState<CodexDeviceLogin>();
  const [oauth, setOAuth] = React.useState<CodexOAuthLogin | undefined>(() =>
    initialActive?.method === 'oauth'
      ? {
          operationId: initialActive.operationId,
          method: 'oauth',
          authUrl: initialActive.authUrl,
          redirectUri: initialActive.redirectUri,
          expiresAt: initialActive.expiresAt,
        }
      : undefined,
  );
  const [resumedDevice, setResumedDevice] = React.useState<{ operationId: string; expiresAt: number } | undefined>(() =>
    initialActive?.method === 'deviceCode'
      ? { operationId: initialActive.operationId, expiresAt: initialActive.expiresAt }
      : undefined,
  );
  const [phase, setPhase] = React.useState<ActivePhase>(() => initialActive?.phase ?? 'awaiting_auth');
  const [callbackReceived, setCallbackReceived] = React.useState<boolean>(() => initialActive?.callbackReceived === true);
  const [callbackUrl, setCallbackUrl] = React.useState('');
  const [submittingCallback, setSubmittingCallback] = React.useState(false);
  const [callbackError, setCallbackError] = React.useState('');
  const [waiting, setWaiting] = React.useState(() => Boolean(initialActive));
  const [cancelling, setCancelling] = React.useState(false);
  const [copied, setCopied] = React.useState<'' | 'url' | 'code'>('');
  const startController = React.useRef<AbortController | null>(null);
  const pollController = React.useRef<AbortController | null>(null);
  const callbackController = React.useRef<AbortController | null>(null);
  const pending = React.useRef<string | null>(initialActive?.operationId ?? null);
  const finish = React.useRef(onFinish);
  const activeChange = React.useRef(onActiveChange);
  const mounted = React.useRef(false);
  const startedOnce = React.useRef(false);
  finish.current = onFinish;
  activeChange.current = onActiveChange;

  function abortLocal() {
    startController.current?.abort();
    startController.current = null;
    pollController.current?.abort();
    pollController.current = null;
    callbackController.current?.abort();
    callbackController.current = null;
  }

  function buildActiveSnapshot(
    nextPhase: ActivePhase,
    nextCallbackReceived: boolean,
    overrideOAuth?: CodexOAuthLogin,
    overrideDevice?: { operationId: string; expiresAt: number },
  ): CodexActiveLogin | null {
    const currentOAuth = overrideOAuth ?? oauth;
    if (currentOAuth) {
      return {
        operationId: currentOAuth.operationId,
        target,
        method: 'oauth',
        phase: nextPhase,
        expiresAt: currentOAuth.expiresAt,
        ...(nextCallbackReceived ? { callbackReceived: true } : {}),
        authUrl: currentOAuth.authUrl,
        redirectUri: currentOAuth.redirectUri,
      };
    }
    const currentDevice = overrideDevice ?? device ?? resumedDevice;
    if (currentDevice) {
      return {
        operationId: currentDevice.operationId,
        target,
        method: 'deviceCode',
        phase: nextPhase,
        expiresAt: currentDevice.expiresAt,
        ...(nextCallbackReceived ? { callbackReceived: true } : {}),
      };
    }
    return null;
  }

  React.useEffect(() => {
    mounted.current = true;
    if (!initialActive && autoStart && !startedOnce.current && !disabled) {
      startedOnce.current = true;
      void start();
    }
    return () => {
      mounted.current = false;
      // Never cancel the server login operation on unmount; only abort local requests.
      abortLocal();
    };
  }, []);

  React.useEffect(() => {
    if (!initialActive || pending.current || startController.current) return;
    pending.current = initialActive.operationId;
    setWaiting(true);
    setPhase(initialActive.phase);
    setCallbackReceived(initialActive.callbackReceived === true);
    if (initialActive.method === 'oauth') {
      setOAuth({
        operationId: initialActive.operationId,
        method: 'oauth',
        authUrl: initialActive.authUrl,
        redirectUri: initialActive.redirectUri,
        expiresAt: initialActive.expiresAt,
      });
    } else {
      setResumedDevice({ operationId: initialActive.operationId, expiresAt: initialActive.expiresAt });
    }
  }, [initialActive]);

  async function copyText(kind: 'url' | 'code', value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(kind);
      setTimeout(() => setCopied(prev => (prev === kind ? '' : prev)), 2000);
    } catch { /* clipboard unavailable */ }
  }

  async function start() {
    if (startController.current || pending.current || disabled) return;
    const controller = new AbortController();
    startController.current = controller;
    setWaiting(true);
    setPhase('awaiting_auth');
    setCallbackReceived(false);
    setCallbackError('');
    try {
      const data: CodexLoginStart = await deviceRequest({
        action: 'start',
        ...(target !== 'managed' && { target }),
        ...(method !== 'deviceCode' && { method }),
      }, controller.signal);
      if (typeof data?.operationId !== 'string' || !/^[a-f0-9]{32}$/.test(data.operationId)) throw new Error();
      if (controller.signal.aborted) return;
      if (!Number.isFinite(data.expiresAt)) throw new Error();
      pending.current = data.operationId;
      if (data.method === 'oauth') {
        if (!isCodexOAuthUrl(data.authUrl) || typeof data.redirectUri !== 'string') throw new Error();
        setOAuth(data);
        activeChange.current?.(buildActiveSnapshot('awaiting_auth', false, data));
      } else {
        const { operationId, userCode, verificationUrl, expiresAt } = data;
        if (!isCodexVerificationUrl(verificationUrl) || typeof userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/.test(userCode)) {
          throw new Error();
        }
        const nextDevice = { operationId, verificationUrl, userCode, expiresAt };
        setDevice(nextDevice);
        activeChange.current?.(buildActiveSnapshot('awaiting_auth', false, undefined, nextDevice));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        pending.current = null;
        activeChange.current?.(null);
        finish.current('failed', error instanceof AccountRequestError ? error.loginBlock : undefined);
      }
    } finally {
      if (startController.current === controller) startController.current = null;
    }
  }

  const activeSession = oauth ?? device ?? resumedDevice;
  const activeOperationId = activeSession?.operationId;
  const activeExpiresAt = activeSession?.expiresAt;
  const phaseRef = React.useRef<ActivePhase>(phase);
  phaseRef.current = phase;
  const callbackReceivedRef = React.useRef<boolean>(callbackReceived);
  callbackReceivedRef.current = callbackReceived;

  React.useEffect(() => {
    if (!activeOperationId || activeExpiresAt === undefined) return;
    const operationId = activeOperationId;
    const expiresAt = activeExpiresAt;
    pollController.current?.abort();
    const controller = new AbortController();
    pollController.current = controller;
    const { signal } = controller;

    function complete(result: Result, reason?: CodexLoginBlock) {
      if (signal.aborted || pending.current !== operationId) return;
      pending.current = null;
      abortLocal();
      activeChange.current?.(null);
      finish.current(result, reason);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      if (signal.aborted) return;
      try {
        const res = await codexLoginStatus(operationId, signal);
        if (signal.aborted) return;
        if (res.status === 'pending') {
          const nextPhase: ActivePhase = res.phase === 'verifying' ? 'verifying' : 'awaiting_auth';
          const nextReceived = res.callbackReceived === true || callbackReceivedRef.current;
          if (nextPhase !== phaseRef.current || nextReceived !== callbackReceivedRef.current) {
            phaseRef.current = nextPhase;
            callbackReceivedRef.current = nextReceived;
            setPhase(nextPhase);
            if (nextReceived) setCallbackReceived(true);
            activeChange.current?.(buildActiveSnapshot(nextPhase, nextReceived));
          }
          timer = setTimeout(poll, nextPhase === 'verifying' ? 500 : 1500);
        } else {
          complete(res.status, res.errorCode);
        }
      } catch (error) {
        if (signal.aborted) return;
        const reason = error instanceof AccountRequestError ? error.loginBlock : undefined;
        complete('failed', reason);
      }
    }

    timer = setTimeout(poll, phaseRef.current === 'verifying' ? 500 : 1000);
    const expiry = setTimeout(() => complete('expired'), Math.max(0, Math.min(expiresAt - Date.now(), 300_000)) + 250);
    return () => {
      clearTimeout(timer);
      clearTimeout(expiry);
      controller.abort();
      if (pollController.current === controller) pollController.current = null;
    };
  }, [activeOperationId, activeExpiresAt, phase]);

  async function submitCallback(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = callbackUrl.trim();
    if (!oauth || !trimmed || submittingCallback || phase === 'verifying' || callbackReceived || disabled) return;
    setSubmittingCallback(true);
    setCallbackError('');
    callbackController.current?.abort();
    const controller = new AbortController();
    callbackController.current = controller;
    try {
      const result = await codexCompleteCallback(oauth.operationId, trimmed, controller.signal);
      if (controller.signal.aborted) return;
      if (result.status === 'succeeded') {
        pending.current = null;
        abortLocal();
        activeChange.current?.(null);
        finish.current('succeeded');
      } else if (result.status !== 'pending') {
        pending.current = null;
        abortLocal();
        activeChange.current?.(null);
        finish.current(result.status, result.errorCode);
      } else {
        const nextPhase: ActivePhase = result.phase === 'verifying' ? 'verifying' : 'awaiting_auth';
        const nextReceived = result.callbackReceived === true || nextPhase === 'verifying';
        phaseRef.current = nextPhase;
        callbackReceivedRef.current = nextReceived;
        setPhase(nextPhase);
        if (nextReceived) setCallbackReceived(true);
        activeChange.current?.(buildActiveSnapshot(nextPhase, nextReceived, oauth));
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof AccountRequestError ? error.loginBlock : undefined;
      setCallbackError(reason ? codexLoginHint(reason, zh)
        : zh ? '提交回调链接失败，请确认链接完整后重试。' : 'Could not complete OAuth callback. Verify the pasted URL and retry.');
    } finally {
      if (callbackController.current === controller) callbackController.current = null;
      if (mounted.current) setSubmittingCallback(false);
    }
  }

  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    abortLocal();
    const operationId = pending.current;
    pending.current = null;
    setDevice(undefined);
    setResumedDevice(undefined);
    setOAuth(undefined);
    setCallbackUrl('');
    setCallbackError('');
    setCallbackReceived(false);
    setPhase('awaiting_auth');
    try {
      const result = operationId ? await codexCancelLogin(operationId) : undefined;
      activeChange.current?.(null);
      if (mounted.current) {
        finish.current(
          !result
            ? 'cancelled'
            : result.status === 'succeeded'
              ? 'succeeded'
              : result.status === 'cancelled'
                ? 'cancelled'
                : 'failed',
          result?.errorCode,
        );
      }
    } catch {
      activeChange.current?.(null);
      if (mounted.current) finish.current('failed');
    }
  }

  const isVerifying = phase === 'verifying' || callbackReceived;
  const verifyingBanner = (
    <div role="status" className="dtr-auth-callout dtr-auth-callout-info" data-codex-login-phase="verifying">
      {callbackReceived
        ? (zh ? '已收到授权回调，正在完成 OpenAI 登录校验与状态刷新…'
          : 'Callback received. Verifying OpenAI sign-in and refreshing status…')
        : (zh ? '已收到 OpenAI 授权确认，正在完成登录校验与状态刷新…'
          : 'OpenAI authorization received. Verifying sign-in and refreshing status…')}
    </div>
  );

  return <>
    {oauth ? <div className="dtr-stack">
      {isVerifying ? verifyingBanner : <>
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
      </>}
    </div> : device ? (isVerifying ? verifyingBanner : <>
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
      <span>{zh ? '在任意浏览器打开上方链接并输入设备码即可完成授权（支持远程/SSH 端口转发，无需本地回调端口）。请勿分享设备码；若需中止，请点击下方「取消登录」。'
        : 'Open the link above in any browser and enter the device code (works over remote/SSH forwarding without a local callback port). Keep it private; click "Cancel sign-in" below to abort.'}</span>
      <strong className="dtr-device-code">{device.userCode}</strong>
    </>) : resumedDevice ? (isVerifying ? verifyingBanner : (
      <div role="status" className="dtr-auth-callout dtr-auth-callout-info">
        {zh
          ? '已有进行中的设备码登录会话，正在等待 OpenAI 授权完成… 出于安全原因不会重新显示设备码；如需重新获取，请先点击下方「取消登录」。'
          : 'A device-code sign-in is already in progress and awaiting OpenAI authorization… For security, the device code is never shown again; click "Cancel sign-in" to start a new one.'}
      </div>
    )) : <span role="status">{cancelling ? (zh ? '正在取消…' : 'Cancelling…')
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
