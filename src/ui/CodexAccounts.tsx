import * as React from 'react';
import { isCodexVerificationUrl, type CodexDeviceLogin, type CodexLoginStatus } from '../core/local-agent-accounts.ts';
import { AccountRequestError, deviceRequest, type CodexLoginBlock } from './account-client.ts';

type Result = Exclude<CodexLoginStatus, 'pending'>;

// Only the explicit device flow owns the short-lived code and polling request.
export function CodexAccounts({ zh, disabled, target = 'managed', onFinish }: {
  zh: boolean; disabled: boolean; target?: 'managed' | 'isolated'; onFinish(result: Result, reason?: CodexLoginBlock): void;
}) {
  const [device, setDevice] = React.useState<CodexDeviceLogin>();
  const [waiting, setWaiting] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const active = React.useRef<AbortController | null>(null);
  const pending = React.useRef<string | null>(null);
  const finish = React.useRef(onFinish);
  const mounted = React.useRef(false);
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
    return () => { mounted.current = false; void stop()?.catch(() => {}); };
  }, []);

  async function start() {
    if (active.current || disabled) return;
    const controller = new AbortController();
    active.current = controller;
    setWaiting(true);
    try {
      const data: CodexDeviceLogin = await deviceRequest({ action: 'start', ...(target !== 'managed' && { target }) }, controller.signal);
      if (typeof data?.operationId !== 'string' || !/^[a-f0-9]{32}$/.test(data.operationId)) throw new Error();
      const { operationId, userCode, verificationUrl, expiresAt } = data;
      if (controller.signal.aborted) {
        void deviceRequest({ action: 'cancel', operationId }).catch(() => {});
        return;
      }
      pending.current = operationId;
      if (!isCodexVerificationUrl(verificationUrl) || typeof userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/.test(userCode)
          || !Number.isFinite(expiresAt)) throw new Error();
      setDevice({ operationId, verificationUrl, userCode, expiresAt });
    } catch (error) {
      if (!controller.signal.aborted) {
        void stop()?.catch(() => {});
        finish.current('failed', error instanceof AccountRequestError ? error.loginBlock : undefined);
      }
    }
  }

  React.useEffect(() => {
    if (!device) return;
    const { operationId, expiresAt } = device;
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
  }, [device]);

  async function cancel() {
    if (cancelling) return;
    setCancelling(true);
    const request = stop();
    setDevice(undefined);
    try {
      const result = await request;
      if (mounted.current) finish.current(result && result.status !== 'cancelled' ? 'failed' : 'cancelled');
    } catch { if (mounted.current) finish.current('failed'); }
  }

  return <>
    {device ? <>
      <a href={device.verificationUrl} target="_blank" rel="noopener noreferrer">
        {zh ? '打开 OpenAI 登录页' : 'Open OpenAI sign-in'}
      </a>
      <span>{zh ? '仅在该页面输入设备码，请勿分享。关闭管理区会取消登录。'
        : 'Enter the code only on that page. Keep it private. Closing this section cancels sign-in.'}</span>
      <strong className="dtr-device-code">{device.userCode}</strong>
    </> : <span role="status">{cancelling ? (zh ? '正在取消…' : 'Cancelling…')
      : waiting ? (zh ? '正在请求设备码…' : 'Requesting a device code…')
      : (zh ? '在 OpenAI 完成登录后，新账号可参与派单。凭据由 Codex 独立保存，本机登录不变。'
        : 'Sign in with OpenAI to make this account available for new tasks. Codex stores its credentials separately. Your CLI login stays unchanged.')}</span>}
    <div className="dtr-controls">
      <button type="button" disabled={cancelling} onClick={cancel}>{zh ? '取消登录' : 'Cancel sign-in'}</button>
      {!waiting && <button type="button" className="dtr-primary" disabled={disabled} onClick={start}>
        {zh ? '获取设备码' : 'Get device code'}
      </button>}
    </div>
  </>;
}
