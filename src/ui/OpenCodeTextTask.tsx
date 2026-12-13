import * as React from 'react';
import { nativeAnswerLimit, nativeNonce, nativePromptLimit, nativeReviewMs, nativeTextModel, safeNativeText,
  type NativeTextRequest } from '../core/opencode-native-text.ts';
import { publicSnapshot, type ProviderSnapshot } from '../core/opencode-providers.ts';
import { AccountRequestError } from './account-client.ts';

type Phase = 'edit' | 'preparing' | 'renew' | 'refreshing' | 'review' | 'sending' | 'blocked' | 'expired' | 'unknown' | 'done';
type Review = { ticket: string; expiresAt: number; prompt: string };

export function OpenCodeTextTask({ model, offer: initialOffer, post, close, zh, disabled }: {
  model: string; offer: string; zh: boolean; disabled: boolean; close(): void;
  post(action: NativeTextRequest | { action:'readProviders'; authorize:true }, signal: AbortSignal): Promise<unknown>;
}) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const [offer, setOffer] = React.useState(initialOffer);
  const [prompt, setPrompt] = React.useState('');
  const [phase, setPhase] = React.useState<Phase>('edit');
  const [answer, setAnswer] = React.useState('');
  const [copy, setCopy] = React.useState('');
  const [retry, setRetry] = React.useState(false);
  const [charges, setCharges] = React.useState(false);
  const review = React.useRef<Review | undefined>(undefined);
  const active = React.useRef<AbortController | undefined>(undefined);
  const focus = React.useRef<HTMLDivElement>(null);
  const provider = nativeTextModel(model)?.provider;
  const valid = !!provider && safeNativeText(prompt, nativePromptLimit);
  const busy = phase === 'preparing' || phase === 'refreshing' || phase === 'sending';

  React.useEffect(() => () => {
    active.current?.abort();
    active.current = undefined;
    review.current = undefined;
  }, []);
  React.useLayoutEffect(() => {
    focus.current?.focus({ preventScroll: true });
    if (phase !== 'preparing') focus.current?.parentElement?.scrollIntoView({ block: 'nearest' });
  }, [phase]);
  React.useEffect(() => {
    if (phase !== 'review' || !review.current) return;
    const current = review.current;
    const timer = setTimeout(() => {
      if (review.current === current) { review.current = undefined; setPhase('expired'); }
    }, Math.max(0, current.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [phase]);

  function edit() {
    review.current = undefined;
    setCharges(false);
    setRetry(false);
    setPhase('edit');
  }

  // A fresh catalog may restore editing only. Never post the draft as part
  // of discovery or carry a review or consent into the new offer.
  async function renew() {
    if (disabled || active.current || phase !== 'renew') return;
    const controller = new AbortController();
    active.current = controller;
    setPhase('refreshing');
    try {
      const body = await post({ action:'readProviders', authorize:true }, controller.signal);
      if (controller.signal.aborted) return;
      const snapshot = publicSnapshot(body as ProviderSnapshot);
      const next = snapshot.sources.flatMap(source => source.models).find(row => row.ref === model)?.textOffer;
      if (!next || next === offer) { setPhase('renew'); return; }
      setOffer(next);
      edit();
    } catch {
      if (!controller.signal.aborted) setPhase('renew');
    } finally { if (active.current === controller) active.current = undefined; }
  }

  async function submit() {
    if (disabled || active.current || !valid || (phase !== 'edit' && phase !== 'review')) return;
    const sending = phase === 'review';
    const current = review.current;
    if (sending) {
      if (!retry || !charges || !current || current.prompt !== prompt) return;
      if (Date.now() >= current.expiresAt) { setPhase('expired'); return; }
    }
    // Clear synchronously. A repeated click cannot reuse the same review.
    review.current = undefined;
    const controller = new AbortController();
    active.current = controller;
    setPhase(sending ? 'sending' : 'preparing');
    try {
      const body = await post(sending
        ? { action:'sendText', ticket:current!.ticket, model, prompt, confirmSend:true, allowRetries:true, acceptMultipleCharges:true }
        : { action:'prepareText', offer, model, prompt, review:true }, controller.signal);
      if (controller.signal.aborted) return;
      if (!body || typeof body !== 'object') throw new Error();
      if (sending) {
        if (Object.keys(body).length !== 1 || !('text' in body) || !safeNativeText(body.text, nativeAnswerLimit)) throw new Error();
        setAnswer(body.text);
        setPrompt('');
        setPhase('done');
      } else {
        if (!('model' in body) || body.model !== model || !('ticket' in body) || typeof body.ticket !== 'string' ||
            !nativeNonce.test(body.ticket) || !('expiresAt' in body) || typeof body.expiresAt !== 'number' ||
            !Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now()) throw new Error();
        review.current = { ticket:body.ticket, prompt, expiresAt:Math.min(Date.now() + nativeReviewMs, body.expiresAt) };
        setPhase('review');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (!sending) { setPhase('renew'); return; }
        setPrompt('');
        setPhase(error instanceof AccountRequestError && error.status === 409 ? 'blocked' : 'unknown');
      }
    } finally { if (active.current === controller) active.current = undefined; }
  }

  function stop() {
    active.current?.abort();
    active.current = undefined;
    if (phase !== 'sending') { setPhase('renew'); return; }
    setPrompt('');
    setPhase('unknown');
  }

  return <section className="dtr-accounts dtr-native-text" aria-label={text('OpenCode 单次文本任务', 'OpenCode one-time text task')}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.defaultPrevented) return;
      if (!busy && !(event.repeat && (phase === 'unknown' || phase === 'renew'))) return;
      event.preventDefault();
      event.stopPropagation();
      if (busy) stop();
    }}>
    <div tabIndex={-1} ref={focus}><strong>{text('单次文本', 'One-time text')} · <bdi>{model}</bdi></strong></div>
    {(phase === 'edit' || phase === 'review' || phase === 'renew') && <>
      <span>{text(`确认后仅发送下方文字到 ${provider?.name}。OpenCode 选择当前 API Key。不附带文件、工具、项目指令或历史。请勿填写密钥。`,
        `Only this text goes to ${provider?.name} after confirmation. OpenCode selects the current API key. No files, tools, project instructions or history. Omit secrets.`)}</span>
      {phase === 'edit' && <span>{text('目录授权自读取起 5 分钟内有效，过期后可保留原文重新授权。',
        'Catalog access lasts 5 minutes from the read. You can renew it without losing your text.')}</span>}
      <label className="dtr-field">{phase === 'review' ? text('核对将发送的原文', 'Review the exact text to send') : text('任务内容', 'Task text')}
        <textarea value={prompt} rows={5} maxLength={nativePromptLimit} autoComplete="off" spellCheck={false}
          readOnly={phase !== 'edit'} aria-invalid={!!prompt && !valid}
          onChange={event => { if (phase === 'edit') setPrompt(event.currentTarget.value); }}/>
      </label>
      {prompt && !valid && <span role="alert">{text('请输入非空纯文本，移除敏感字段、密钥或控制字符。',
        'Enter plain text and remove sensitive fields, keys or control characters.')}</span>}
      {phase === 'review' && <>
        <span>{text('确认仅本次有效，60 秒后过期。停止等待不会撤回已发请求。',
          'This confirmation expires in 60 seconds. Stopping cannot recall a sent request.')}</span>
        <label><input type="checkbox" checked={retry} onChange={e => setRetry(e.currentTarget.checked)}/>
          {text('我允许 OpenCode 自动重试。2.5.1 遇到限流时可能额外重试 3 次。',
            'I allow OpenCode to retry. Version 2.5.1 may retry up to 3 times after rate limiting.')}</label>
        <label><input type="checkbox" checked={charges} onChange={e => setCharges(e.currentTarget.checked)}/>
          {text('我接受本次请求及重试可能产生多次费用。', 'I accept possible multiple charges for this request and its retries.')}</label>
      </>}
    </>}
    {phase === 'renew' && <span role="alert">{provider?.id === 'google'
      ? text('核对未完成，原文已保留。请在 OpenCode 确认该模型仍可使用 Google API Key，再授权读取。不会改用同名的 AI Plan 模型。',
        'Review incomplete. Your text is preserved. Check that this model still uses a Google API key in OpenCode, then authorize a fresh read. A matching AI Plan model cannot replace it.')
      : text('核对未完成，原文已保留。请重新授权读取目录，确认原模型仍可用后再核对。',
        'Review incomplete. Your text is preserved. Authorize a fresh read to check the same model, then review again.')}</span>}
    {busy && <span role="status">{phase === 'refreshing' ? text('正在重新读取目录…', 'Reading the catalog again…')
      : phase === 'preparing' ? text('正在准备确认…', 'Preparing review…')
      : text('正在复核并发送。中止后已发请求仍可能计费。', 'Checking and sending. Sent requests may still incur charges if stopped.')}</span>}
    {phase === 'blocked' && <span role="alert">{text('未通过发送前检查。请核对已保存的 OpenCode 开关、API Key 和模型，再重新读取目录。',
      'Preflight failed. Check the saved OpenCode switch, API key and model, then read the catalog again.')}</span>}
    {phase === 'expired' && <span role="alert">{text('确认已过期，未发送。', 'Confirmation expired. Nothing was sent.')}</span>}
    {phase === 'unknown' && <span role="alert">{text('结果未知。请求可能已发送、重试并计费。Octopus 不会重发，请先在供应商处核对用量。',
      'Outcome unknown. The request may have been sent, retried and billed. Octopus will not resend it. Check provider usage first.')}</span>}
    {phase === 'done' && <>
      <label className="dtr-field">{text('文本结果', 'Text result')}
        <textarea readOnly value={answer} rows={9} spellCheck={false}/>
      </label>
      <span role="status">{copy}</span>
    </>}
    <div className="dtr-controls">
      {busy ? <button type="button" onClick={stop}>{text('中止', 'Stop')}</button>
        : <button type="button" onClick={close}>{text('关闭并清除', 'Close and clear')}</button>}
      {phase === 'renew' && <button type="button" className="dtr-primary" disabled={disabled} onClick={renew}>
        {text('重新授权读取目录', 'Authorize a fresh read')}
      </button>}
      {(phase === 'expired' || phase === 'review') && <button type="button" onClick={edit}>{text('返回编辑', 'Edit text')}</button>}
      {(phase === 'edit' || phase === 'review') && <button type="button" className="dtr-primary"
        disabled={disabled || !valid || (phase === 'review' && (!retry || !charges))} onClick={submit}>
        {phase === 'edit' ? text('核对发送内容', 'Review text') : text('确认发送本次任务', 'Confirm and send this task')}
      </button>}
      {phase === 'done' && <button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(answer); setCopy(text('已复制。', 'Copied.')); }
        catch { setCopy(text('请选中结果手动复制。', 'Select the result and copy it manually.')); }
      }}>{text('复制结果', 'Copy result')}</button>}
    </div>
  </section>;
}
