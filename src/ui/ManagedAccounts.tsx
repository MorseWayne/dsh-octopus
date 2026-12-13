import * as React from 'react';
import {
  ACCOUNT_LABEL_LIMIT, OPENCODE_LABEL_LIMIT, type ManagedAccount, type OpenCodeAccountAction,
} from '../core/local-agent-accounts.ts';
import type { AgentAccountStatus, LocalAgentStatus } from '../core/local-agents.ts';
import { AccountRequestError, canUseOpenCodeKeys, codexLoginHint, manageAccounts, trustedKeyOrigin,
  type ManagedExecutor, type ManagementList } from './account-client.ts';
import { CodexAccounts } from './CodexAccounts.tsx';
import { LocalProviderDetails, OpenCodeLocalAccounts } from './OpenCodeLocalAccounts.tsx';
import { OpenCodePaidModels } from './OpenCodePaidModels.tsx';

interface Props {
  agent: ManagedExecutor;
  zh: boolean;
  disabled: boolean;
  savedEnabled: boolean;
  initialAdd: boolean;
  onOpenRouting?: (() => void) | undefined;
  live: boolean;
  expiresAt: number | undefined;
  status: LocalAgentStatus | undefined;
  bindings(accountId: string): string[];
  refresh(): void;
}

type Edit = { action: 'rename' | 'remove' | 'setEnabled' | 'paid'; row: ManagementList['accounts'][number] } | { action: 'add' } | { action: 'local' };

function accountState(row: ManagedAccount, probe: AgentAccountStatus | undefined, zh: boolean) {
  if (!row.enabled) return zh ? '已停用' : 'Disabled';
  if (row.busy) return zh ? '使用中' : 'In use';
  if (probe?.signedIn === false) return zh ? '已启用，登录失效' : 'Enabled, signed out';
  const identity = probe?.signedIn === true ? (zh ? '已登录' : 'Signed in')
    : (zh ? '已启用，身份未确认' : 'Enabled, identity unconfirmed');
  const quota = probe?.signedIn === true ? probe.quotaState ?? probe.quota?.status : undefined;
  return identity + ' · ' + (quota === 'exhausted' ? (zh ? '额度耗尽' : 'Quota exhausted')
    : quota === 'warning' ? (zh ? '额度偏低' : 'Low quota')
    : quota === 'ok' ? (zh ? '额度正常' : 'Quota available') : (zh ? '额度未知' : 'Quota unknown'));
}

export function ManagedAccounts({ agent, zh, disabled, savedEnabled, live, expiresAt, status, bindings, refresh,
  initialAdd, onOpenRouting }: Props) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const codex = agent === 'codex';
  const [list, setList] = React.useState<ManagementList>();
  const [busy, setBusy] = React.useState(false);
  const [edit, setEdit] = React.useState<Edit>();
  const [notice, setNotice] = React.useState('');
  const [error, setError] = React.useState('');
  const [retryName, setRetryName] = React.useState('');
  const [added, setAdded] = React.useState(false);
  const active = React.useRef<AbortController | null>(null);
  const opener = React.useRef<HTMLButtonElement | null>(null);
  const addButton = React.useRef<HTMLButtonElement | null>(null);
  const localButton = React.useRef<HTMLButtonElement | null>(null);
  const region = React.useRef<HTMLDivElement>(null);
  const feedback = React.useRef<HTMLDivElement>(null);
  const routingButton = React.useRef<HTMLButtonElement>(null);
  const label = React.useRef<HTMLInputElement>(null);
  const keyInput = React.useRef<HTMLInputElement>(null);
  const bindKey = React.useCallback((node: HTMLInputElement | null) => {
    // A permission or probe change can unmount the field before a submit.
    if (!node && keyInput.current) keyInput.current.value = '';
    keyInput.current = node;
  }, []);
  const refreshButton = React.useRef<HTMLButtonElement>(null);
  const trusted = trustedKeyOrigin(location.origin);
  const access = { list, savedEnabled, live, expiresAt, status };
  const canAddKey = () => canUseOpenCodeKeys(access, location.origin);
  const addBlocked = !trusted
    ? text('请使用 HTTPS 或在本机通过回环地址打开 DSH，才能提交专用密钥。', 'Use HTTPS or open DSH on localhost to submit a dedicated key.')
    : !savedEnabled
      ? text('请先启用 OpenCode 并保存设置。', 'Enable OpenCode and save settings first.')
      : !list?.canSubmitApiKey
        ? text('宿主未允许提交密钥。请检查凭据服务和受信任的 CLI 配置。', 'The host does not accept keys. Check its credential service and trusted CLI configuration.')
        : text('请确认已保存的 OpenCode 2.5.1 可用，然后刷新检测。', 'Check the saved OpenCode 2.5.1 executable, then refresh detection.');
  const canAdd = codex ? !!status?.command && savedEnabled : !disabled && canAddKey();
  const showAdd = edit?.action === 'add';
  const row = edit && 'row' in edit ? edit.row : undefined;
  const affected = row && (edit?.action === 'remove' || (edit?.action === 'setEnabled' && row.enabled))
    ? bindings(row.accountId) : [];
  const locked = busy || !!edit;
  const limit = codex ? ACCOUNT_LABEL_LIMIT : OPENCODE_LABEL_LIMIT;

  const restoreFocus = React.useRef<'add' | 'local' | 'opener' | null>(null);
  function done(message: string) {
    restoreFocus.current = edit?.action === 'add' || edit?.action === 'local' ? edit.action : 'opener';
    setEdit(undefined);
    setRetryName('');
    setError('');
    setNotice(message);
  }
  React.useLayoutEffect(() => {
    if (busy || edit || !restoreFocus.current) return;
    const trigger = restoreFocus.current === 'add' ? addButton.current :
      restoreFocus.current === 'local' ? localButton.current : opener.current;
    restoreFocus.current = null;
    const target = routingButton.current ?? (trigger?.isConnected && !trigger.disabled ? trigger : refreshButton.current);
    target?.focus({ preventScroll: true });
    (error || notice ? feedback.current : target)?.scrollIntoView({ block: 'center' });
  }, [busy, edit, error, notice]);
  function begin(event: React.MouseEvent<HTMLButtonElement>, action: Edit) {
    opener.current = event.currentTarget;
    setEdit(action);
    setAdded(false);
    setError('');
    setNotice('');
  }
  React.useLayoutEffect(() => {
    if (!edit || busy) return;
    if (!error) (retryName && showAdd ? keyInput.current : label.current ?? region.current)?.focus({ preventScroll: true });
    region.current?.scrollIntoView({ block: 'center' });
  }, [edit, busy, error, retryName, showAdd]);
  React.useEffect(() => {
    if (codex || !showAdd || busy) return;
    if (!canAdd) {
      done('');
      setError(addBlocked);
      return;
    }
    if (!expiresAt) return;
    const timer = setTimeout(() => {
      done('');
      setError(text('检测已过期，请刷新账号后重试。', 'Detection expired. Refresh accounts and try again.'));
    }, Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [codex, showAdd, busy, expiresAt, zh, canAdd, addBlocked]);

  async function run(action: Exclude<OpenCodeAccountAction, { action: 'previewLocal' }>, success = '', openAdd = false) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setNotice('');
    setAdded(false);
    try {
      const result = await manageAccounts(agent, action, controller.signal, access);
      if (controller.signal.aborted) return;
      setList(result);
      // Reconcile an uncertain submission with a read. Never replay the previous POST.
      if (action.action === 'list' && retryName && result.accounts.some(a => a.label === retryName)) {
        setRetryName('');
        setNotice(text('已找到同名账号，请核对列表。', 'An account with that name exists. Check the list.'));
        refresh();
      } else if (openAdd && !disabled && result.accounts.length < result.limit &&
          (codex ? canAdd : canUseOpenCodeKeys({ ...access, list: result }, location.origin))) {
        setEdit({ action: 'add' });
      }
      if (success) done(success);
      if (action.action === 'add') setAdded(true);
      if (action.action !== 'list') refresh();
    } catch (cause) {
      if (controller.signal.aborted) return;
      const code = cause instanceof AccountRequestError ? cause.status : 0;
      if (action.action === 'list' || code === 401 || code === 403) setList(undefined);
      if (action.action === 'grantPaid' || action.action === 'revokePaid') {
        done('');
        setList(undefined);
        refresh();
        setError(text('未确认授权变更。请刷新账号核对结果。', 'Authorization change unconfirmed. Refresh accounts to verify.'));
        return;
      }
      if (action.action === 'add') {
        done('');
        // Only the validated public label survives a failed submission.
        setRetryName(action.label);
      }
      setError(code === 401 || code === 403
        ? text('请重新连接已认证的 DSH 页面，再刷新账号。', 'Reconnect to an authenticated DSH page and refresh accounts.')
        : action.action === 'list'
          ? text('账号管理暂不可用。请检查宿主插件并重试，默认通道不受影响。',
            'Account management is unavailable. Check the host plugin and retry. The default channel is unaffected.')
          : action.action === 'add'
            ? text('未确认添加结果。密钥已清空。重试会先核对账号列表。', 'Addition unconfirmed. The key was cleared. Retry checks the account list first.')
            : text('操作未确认。请取消编辑，等待在途任务结束后刷新账号。', 'Change unconfirmed. Cancel editing, wait for active tasks and refresh accounts.'));
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  React.useEffect(() => {
    void run({ action: 'list' }, '', initialAdd);
    return () => { active.current?.abort(); active.current = null; };
  }, [agent]);

  function confirm() {
    if (!edit || edit.action === 'local' || edit.action === 'paid' || disabled || active.current) return;
    const name = label.current?.value.trim() ?? '';
    if (edit.action === 'add' || edit.action === 'rename') {
      const valid = codex ? /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u : /^[\p{L}\p{N} ._()-]+$/u;
      if (!valid.test(name) || name.length > limit || /^sk-/i.test(name) ||
        list?.accounts.some(a => a.label === name && a.accountId !== row?.accountId)) {
        if (keyInput.current) keyInput.current.value = '';
        setError(text('请使用不重复的简短名称，以字母或数字开头。', 'Use a unique short name starting with a letter or number.'));
        label.current?.focus();
        return;
      }
    }
    if (edit.action === 'add') {
      const input = keyInput.current;
      if (codex || !input || !canAddKey()) { done(''); setError(addBlocked); return; }
      const apiKey = input.value;
      input.value = '';
      if (apiKey.length < 16 || apiKey.length > 512 || !/^[a-zA-Z0-9._~+/-]+=*$/.test(apiKey) || name.includes(apiKey)) {
        setError(text('请检查专用密钥格式，并确保名称不包含密钥。', 'Check the dedicated key format and keep the key out of the name.'));
        input.focus();
        return;
      }
      void run({ action: 'add', label: name, apiKey }, text('已保存，密钥有效性和额度尚未确认。可在场景路由选择 OpenCode 模型，再绑定此账号。',
        'Saved. Key validity and quota are unconfirmed. Choose an OpenCode model in Scenario routing, then select this account.'));
      return;
    }
    const { accountId, enabled } = edit.row;
    if (edit.action === 'rename') void run({ action: 'rename', accountId, label: name }, text('已重命名。', 'Renamed.'));
    else if (edit.action === 'remove') void run({ action: 'remove', accountId }, text('已移除。请检查绑定的场景。', 'Removed. Review pinned scenarios.'));
    else void run({ action: 'setEnabled', accountId, enabled: !enabled },
      enabled ? text('已停用。', 'Disabled.') : text('已启用。', 'Enabled.'));
  }

  const addKey = showAdd && !codex && canAdd;
  const rename = text('重命名', 'Rename');
  const remove = text('移除', 'Remove');
  return <section className="dtr-accounts" data-accounts={agent} aria-label={text('账号管理', 'Manage accounts')}>
    <div className="dtr-local-models-row">
      <span>{text('确认后立即生效，丢弃设置草稿不会撤销。', 'Changes apply immediately and survive discarding settings drafts.')}</span>
      <button ref={refreshButton} type="button" className="dtr-link" disabled={locked}
        onClick={() => { refresh(); void run({ action: 'list' }); }}>{text('刷新账号', 'Refresh accounts')}</button>
    </div>
    <span>{codex ? text('默认沿用本机 CLI。受管账号独立登录，无需另配模型或路由。', 'The default follows your CLI. Separate sign-ins need no new model or route.')
      : text('默认免密。专用账号仅在任务或场景中点名时使用，可能产生费用。', 'No key is needed by default. Named accounts apply only when chosen for a task or scenario. Charges may apply.')}</span>
    {!codex && !trusted && !list && <span>{addBlocked}</span>}
    {list?.accounts.map(account => <div key={account.accountId} className="dtr-account-row">
      <div><strong>{account.label}</strong><div>{accountState(account, live ? status?.accounts?.find(a => a.accountId === account.accountId) : undefined, zh)}</div>
        {account.local && <LocalProviderDetails local={account.local} zh={zh}/>}</div>
      <div className="dtr-controls" role="group" aria-label={account.label}>
        {!codex && !account.local && <button type="button" className="dtr-link" disabled={locked || (disabled && !account.paidModels?.length)}
          onClick={e => begin(e, { action: 'paid', row: account })}>
          {text('付费模型', 'Paid models')}{account.paidModels?.length ? ' (' + account.paidModels.length + ')' : ''}
        </button>}
        <button type="button" disabled={locked || disabled || (account.busy && !account.local)} onClick={e => begin(e, { action: 'setEnabled', row: account })}>
          {account.enabled ? text('停用', 'Disable') : text('启用', 'Enable')}</button>
        <button type="button" className="dtr-link" disabled={locked || disabled || account.busy}
          onClick={e => begin(e, { action: 'rename', row: account })}>{rename}</button>
        <button type="button" className="dtr-link" disabled={locked || disabled || (account.busy && !account.local)}
          onClick={e => begin(e, { action: 'remove', row: account })}>{account.local ? text('撤销绑定', 'Revoke binding') : remove}</button>
      </div>
    </div>)}
    {!edit && <div ref={feedback} className="dtr-account-feedback">
      {error && <span role="alert" className="dtr-text-warn">{retryName && <strong>{retryName} · </strong>}{error}</span>}
      <span role="status">{busy ? text('正在处理…', 'Working…') : notice}</span>
      {added && onOpenRouting && <button type="button" className="dtr-link" ref={routingButton} onClick={onOpenRouting}>
        {text('前往场景路由', 'Go to Scenario routing')}
      </button>}
      {list && (list.accounts.length >= list.limit
        ? <span>{text('已达账号上限。请先移除不用的账号。', 'Account limit reached. Remove an unused account first.')}</span>
        : canAdd ? <button ref={addButton} type="button" className="dtr-link" disabled={disabled || busy}
            onClick={e => retryName && error ? void run({ action: 'list' }, '', true) : begin(e, { action: 'add' })}>
            {retryName && error ? text('重试并重新输入密钥', 'Retry with a new key entry') : text('添加账号', 'Add account')}
          </button>
          : !error && !added && <span>{codex ? text('请先启用并保存 Codex CLI，再刷新检测。', 'Enable and save Codex CLI, then refresh detection.') : addBlocked}</span>)}
      {!codex && list && list.accounts.length < list.limit && canAdd &&
        <button ref={localButton} type="button" className="dtr-link" disabled={disabled || busy} onClick={e => begin(e, { action: 'local' })}>
          {text('绑定本机供应商', 'Bind local provider')}
        </button>}
    </div>}
    {edit && <div className="dtr-account-edit" ref={region} tabIndex={-1}
      onKeyDown={e => {
        if (edit.action === 'local' && e.target !== e.currentTarget) return;
        if (e.key === 'Escape' && !busy) { e.stopPropagation(); e.preventDefault(); done(''); }
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); confirm(); }
      }}>
      {edit.action === 'local' ? <OpenCodeLocalAccounts zh={zh} disabled={disabled} access={access} finish={result => {
        if (!result) { done(''); return; }
        setList(result);
        setAdded(true);
        done(text('已绑定。密钥有效性和额度尚未验证，请在任务或场景中指定账号。', 'Bound. Key validity and quota are unverified. Select this account in a task or scenario.'));
        refresh();
      }}/> : edit.action === 'paid' ? <OpenCodePaidModels key={status?.probedAt} row={edit.row} zh={zh} busy={busy}
        status={canAddKey() ? status : undefined} expiresAt={expiresAt} disabled={disabled} onCancel={() => done('')}
        onChange={action => void run(action, action.action === 'grantPaid'
          ? text('已授权 24 小时，正在刷新模型列表。', 'Authorized for 24 hours. Refreshing models.')
          : text('已撤销授权，正在刷新模型列表。', 'Authorization revoked. Refreshing models.'))} />
        : showAdd && codex ? <CodexAccounts zh={zh} disabled={disabled || !canAdd} onFinish={(result, reason) => {
        done(result === 'succeeded' ? text('登录成功，已启用。', 'Signed in and enabled.') : result === 'cancelled' ? text('已取消登录。', 'Sign-in cancelled.') : '');
        if (reason) setError(codexLoginHint(reason, zh));
        else if (result === 'succeeded') {
          refresh();
          void run({ action: 'list' }, text('登录成功，已启用。', 'Signed in and enabled.'));
        } else if (result !== 'cancelled') setError(result === 'expired'
          ? text('设备码已过期，请重新添加。', 'Code expired. Add the account again.')
          : text('未确认登录。请刷新账号，检查 CLI 和重复身份后重试。', 'Sign-in unconfirmed. Refresh accounts, check the CLI and avoid duplicate identities.'));
      }}/> : <>
        {row && <strong>{row.label}</strong>}
        {showAdd && <span>{addKey ? text('仅使用为 OpenCode 官方供应商 opencode（Zen）新建的专用 API 密钥。由宿主保存，提交后无法查看。',
          'Use a new API key dedicated to the official opencode provider (Zen). The host stores it. You cannot view it here later.') : addBlocked}</span>}
        {(edit.action === 'rename' || addKey) && <label className="dtr-field">{text('账号名称', 'Account name')}
          <input ref={label} maxLength={limit} defaultValue={row?.label ?? retryName} autoComplete="off" disabled={busy || disabled}/>
        </label>}
        {addKey && <label className="dtr-field">{text('OpenCode 专用 API 密钥', 'Dedicated OpenCode API key')}
          <input type="password" ref={bindKey} autoComplete="new-password" spellCheck={false} maxLength={512} disabled={busy || disabled}/>
        </label>}
        {edit.action === 'rename' && <span>{text('只更改显示名，任务和场景绑定不变。', 'Only the display name changes. Task and scenario bindings stay intact.')}</span>}
        {edit.action === 'remove' && row?.local && <span>{text('撤销后不能续聊，绑定场景需重新选择账号。本机配置和登录保持不变。',
          'Revoking ends session access. Update pinned scenarios. Local configuration and login stay unchanged.')}</span>}
        {edit.action === 'remove' && !row?.local && <span>{text('永久移除此身份和本地凭据。原会话无法续聊，绑定场景需重新选择账号。重新添加会创建新身份。',
          'Permanently remove this identity and local credentials. Its sessions cannot resume. Choose another account for pinned scenarios. Adding it again creates a new identity.')}</span>}
        {edit.action === 'remove' && <span>{codex
          ? text('同时删除此账号的本地 Codex 会话文件，本机 CLI 不受影响。', 'This also deletes its local Codex sessions. Your default CLI stays unchanged.')
          : text('如需撤销密钥，请另行在供应商处操作。', 'Revoke the key separately with the provider if needed.')}</span>}
        {!codex && (edit.action === 'remove' || (edit.action === 'setEnabled' && edit.row.enabled)) &&
          <span>{text('此账号正在执行的任务可能中止。', 'Active tasks on this account may stop.')}</span>}
        {edit.action === 'setEnabled' && <span>{edit.row.enabled
          ? text('绑定场景无法使用此账号，旧会话暂停续聊，重新启用后可恢复。', 'Pinned scenarios and existing sessions cannot use this account until it is enabled again.')
          : text('恢复此账号的派单和原会话续聊。', 'Allow tasks and existing sessions to use this account again.')}</span>}
        {edit.action === 'setEnabled' && edit.row.enabled && !!edit.row.paidModels?.length &&
          <span>{text('停用会撤销所有付费授权。', 'Disabling this account revokes all paid model authorizations.')}</span>}
        {affected.length > 0 && <span>{text('涉及的场景（含草稿）', 'Affected scenarios including drafts')} · {affected.join(zh ? '、' : ', ')}</span>}
        {error && <span role="alert" className="dtr-text-warn">{error}</span>}
        {busy && <span role="status">{text('正在处理…', 'Working…')}</span>}
        <div className="dtr-controls">
          <button type="button" disabled={busy} onClick={() => done('')}>{text('取消', 'Cancel')}</button>
          {(!showAdd || addKey) && <button type="button" disabled={busy || disabled} onClick={confirm}
            className={edit.action === 'remove' ? 'dtr-danger-button' : 'dtr-primary'}>
            {edit.action === 'remove' ? text('确认移除', 'Confirm removal') : text('确认', 'Confirm')}
          </button>}
        </div>
      </>}
    </div>}
  </section>;
}
