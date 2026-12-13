import * as React from 'react';
import { OPENCODE_LABEL_LIMIT, type OpenCodeLocalIssue, type OpenCodeLocalPreview,
  type OpenCodeLocalProvider } from '../core/local-agent-accounts.ts';
import { canUseOpenCodeKeys, manageAccounts, previewLocalProviders, type KeyAccess, type ManagementList } from './account-client.ts';

const issues: Record<OpenCodeLocalIssue, [string, string]> = {
  config: ['未找到固定位置的 OpenCode 配置。', 'No OpenCode configuration found at the listed location.'],
  unsafe: ['文件不安全或无法读取。请使用本人所有的普通文件，含密钥的文件仅限本人访问。', 'Unsafe or unreadable file. Use regular files you own and keep files with keys private.'],
  format: ['仅支持静态 JSON 中的 providers 或 provider。请移除动态选项、额外请求头和模型覆盖。', 'Use static JSON with providers or provider. Dynamic options, extra headers and model overrides are unsupported.'],
  package: ['仅支持内置 OpenAI 兼容供应商。', 'Only the built-in OpenAI-compatible provider is supported.'],
  target: ['仅支持公网 HTTPS 域名，不含端口、参数或凭据。路径限 /、/v1、/api/v1、/openai/v1、/compatible-mode/v1。',
    'Use a public HTTPS hostname without ports, parameters or credentials. Allowed roots are /, /v1, /api/v1, /openai/v1 and /compatible-mode/v1.'],
  models: ['请明确列出模型 ID，例如 org/model:variant。绑定后使用完整名称 studio/org/model:variant。不支持别名和动态配置。', 'List explicit model IDs such as org/model:variant. Use the full name studio/org/model:variant after binding. Aliases and dynamic settings are unsupported.'],
  credential: ['需要静态 API 密钥或同名的 API 密钥登录。无法使用 OAuth、环境变量或文件引用。', 'Use a static API key or an API key login for the same provider. OAuth, environment and file references are unsupported.'],
  disabled: ['已跳过配置中未启用的供应商。', 'Skipped providers disabled in the configuration.'],
  ignored: ['已忽略插件、脚本等无关配置。', 'Unrelated settings, including plugins and scripts, are ignored.'],
};

export function LocalProviderDetails({ local, zh }: { local: OpenCodeLocalProvider; zh: boolean }) {
  return <span>
    {local.source === 'login' ? (zh ? '本机 API 密钥登录' : 'Local API key login') : (zh ? '本机配置密钥' : 'Key in local config')}
    {' · '}<bdi>{local.baseURL}</bdi><br/>
    {local.models.join(zh ? '、' : ', ')}
  </span>;
}

export function OpenCodeLocalAccounts({ zh, access, disabled, finish }: {
  zh: boolean; access: KeyAccess; disabled: boolean; finish(result?: ManagementList): void;
}) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const [preview, setPreview] = React.useState<OpenCodeLocalPreview>();
  const [selected, setSelected] = React.useState<number>();
  const [accepted, setAccepted] = React.useState(false);
  const [name, setName] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [expired, setExpired] = React.useState(false);
  const feedback = React.useRef<HTMLSpanElement>(null);
  const active = React.useRef<AbortController | null>(null);
  const choice = selected === undefined ? undefined : preview?.providers[selected];
  const valid = /^[\p{L}\p{N} ._()-]+$/u.test(name.trim()) && !/^sk-/i.test(name.trim()) &&
    !access.list?.accounts.some(a => a.label === name.trim());
  const ready = !disabled && !expired && canUseOpenCodeKeys(access, location.origin);
  React.useEffect(() => () => { active.current?.abort(); }, []);
  React.useEffect(() => {
    if (!preview) return;
    feedback.current?.focus();
    const timer = setTimeout(() => setExpired(true), Math.min(300_000, (access.expiresAt ?? Infinity) - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, access.expiresAt]);

  async function request(bind: boolean) {
    if (active.current || !ready || (bind && (!choice || !accepted || !valid))) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    try {
      if (bind && choice) {
        const result = await manageAccounts('opencode', { action: 'bindLocal', label: name.trim(),
          token: choice.token, acceptCharges: true }, controller.signal, access);
        if (!controller.signal.aborted) finish(result);
      } else {
        const result = await previewLocalProviders(controller.signal, access);
        if (controller.signal.aborted) return;
        setPreview(result);
        setSelected(result.providers.length === 1 ? 0 : undefined);
        setName(result.providers.length === 1 ? result.providers[0]!.provider : '');
        setAccepted(false);
      }
    } catch {
      if (controller.signal.aborted) return;
      setPreview(undefined);
      setError(bind
        ? text('未确认绑定。请刷新账号，若来源、程序已变化或预览已过期，请重新授权预览。',
          'Binding unconfirmed. Refresh accounts and preview again if the files or CLI changed or the preview expired.')
        : text('无法预览。请重新连接所有者页面并刷新检测。', 'Preview unavailable. Reconnect as the owner and refresh detection.'));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div style={{ display: 'contents' }} onKeyDown={e => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (!active.current) finish();
  }}>
    <strong>{text('绑定本机 OpenCode 供应商', 'Bind a local OpenCode provider')}</strong>
    <span>{text('只读检查以下文件。预览不会联网，也不会运行插件或脚本。', 'Read only these files. Preview runs offline without plugins or scripts.')}
      <br/>~/.config/opencode/opencode.json<br/>~/.local/share/opencode/auth.json</span>
    {preview && <>
      <span role="status" ref={feedback} tabIndex={-1}>{preview.providers.length
        ? text('请核对目标地址和全部模型。预览最多保留 5 分钟，检测过期后请重新授权。', 'Verify the destination and all models. Authorize again after 5 minutes or when detection expires.')
        : text('没有可绑定的供应商。', 'No eligible providers found.')}</span>
      {preview.issues.map(issue => <span key={issue}>{text(...issues[issue])}</span>)}
      {preview.providers.map((local, index) => <label key={index} className="dtr-check-line">
        <input type="radio" name="opencode-provider" checked={selected === index} disabled={busy || !ready}
          onChange={() => { setSelected(index); setName(local.provider); setAccepted(false); }}/>
        <span><strong>{local.provider}</strong><br/><LocalProviderDetails local={local} zh={zh}/></span>
      </label>)}
      {choice && <>
        <label className="dtr-field">{text('账号名称', 'Account name')}
          <input autoComplete="off" disabled={busy || !ready} maxLength={OPENCODE_LABEL_LIMIT} value={name}
            onChange={e => setName(e.target.value)}/>
        </label>
        {!valid && <span role="alert">{text('请使用不重复的简短名称。', 'Use a short, unique name.')}</span>}
        <span>{text('仅限点名使用，支持只读文本任务。每次执行核对原文件，变更后需重新绑定。', 'Explicit selection only for read-only text tasks. Each turn rechecks the files. Bind again after changes.')}</span>
        <label className="dtr-check-line"><input type="checkbox" checked={accepted} disabled={busy || !ready}
          onChange={e => setAccepted(e.target.checked)}/>
          <span><strong>{choice.provider} · <bdi>{choice.baseURL}</bdi> · {choice.models.length}{text(' 个模型', choice.models.length === 1 ? ' model' : ' models')}</strong><br/>
            {text('我授权通过此密钥向所选地址发送任务和上下文，使用所列模型并承担可能产生的费用。价格未知。',
            'I authorize sending tasks and context to this destination with this key and the listed models. I accept possible charges. Pricing is unknown.')}</span>
        </label>
      </>}
    </>}
    {error && <span role="alert" className="dtr-text-warn">{error}</span>}
    {!ready && <span role="alert">{text('请取消并刷新 OpenCode 检测。', 'Cancel and refresh OpenCode detection.')}</span>}
    {busy && <span role="status">{text('正在处理…', 'Working…')}</span>}
    <div className="dtr-controls">
      <button type="button" disabled={busy} onClick={() => finish()}>{text('取消', 'Cancel')}</button>
      <button type="button" className={preview ? 'dtr-link' : 'dtr-primary'} disabled={busy || !ready}
        onClick={() => void request(false)}>{text('授权读取并预览', 'Authorize read and preview')}</button>
      {choice && preview && <button type="button" className="dtr-primary" disabled={busy || !ready || !accepted || !valid}
        onClick={() => void request(true)}>{text('确认绑定', 'Confirm binding')}</button>}
    </div>
  </div>;
}
