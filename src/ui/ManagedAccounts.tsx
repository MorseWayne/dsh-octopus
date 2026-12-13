import * as React from 'react';
import {
  ACCOUNT_LABEL_LIMIT, OPENCODE_LABEL_LIMIT, type ManagedAccount, type OpenCodeAccountAction,
} from '../core/local-agent-accounts.ts';
import type { AgentAccountStatus, LocalAgentStatus } from '../core/local-agents.ts';
import { AccountRequestError, canUseOpenCodeKeys, codexLoginHint, hasOpenCodeBindings, manageAccounts,
  type ManagedExecutor, type ManagementList } from './account-client.ts';
import { CodexAccounts } from './CodexAccounts.tsx';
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

type Edit = { action: 'rename' | 'remove' | 'setEnabled' | 'paid'; row: ManagementList['accounts'][number] } | { action: 'add' };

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
  const [hasBindings, setHasBindings] = React.useState<boolean | 'failed'>(false);
  const [expanded, setExpanded] = React.useState(false);
  const active = React.useRef<AbortController | null>(null);
  const opener = React.useRef<HTMLButtonElement | null>(null);
  const addButton = React.useRef<HTMLButtonElement | null>(null);
  const region = React.useRef<HTMLDivElement>(null);
  const feedback = React.useRef<HTMLDivElement>(null);
  const label = React.useRef<HTMLInputElement>(null);
  const refreshButton = React.useRef<HTMLButtonElement>(null);
  const access = { list, savedEnabled, live, expiresAt, status };
  const canGrantPaid = () => canUseOpenCodeKeys(access, location.origin);
  const canAdd = codex && !!status?.command && savedEnabled;
  const showAdd = edit?.action === 'add';
  const row = edit && 'row' in edit ? edit.row : undefined;
  const affected = row && (edit?.action === 'remove' || (edit?.action === 'setEnabled' && row.enabled))
    ? bindings(row.accountId) : [];
  const locked = busy || !!edit;
  const limit = codex ? ACCOUNT_LABEL_LIMIT : OPENCODE_LABEL_LIMIT;

  const restoreFocus = React.useRef<'add' | 'opener' | null>(null);
  function done(message: string) {
    restoreFocus.current = edit?.action === 'add' ? edit.action : 'opener';
    setEdit(undefined);
    setError('');
    setNotice(message);
  }
  React.useLayoutEffect(() => {
    if (busy || edit || !restoreFocus.current) return;
    const trigger = restoreFocus.current === 'add' ? addButton.current : opener.current;
    restoreFocus.current = null;
    const target = trigger?.isConnected && !trigger.disabled ? trigger : refreshButton.current;
    target?.focus({ preventScroll: true });
    (error || notice ? feedback.current : target)?.scrollIntoView({ block: 'center' });
  }, [busy, edit, error, notice]);
  function begin(event: React.MouseEvent<HTMLButtonElement>, action: Edit) {
    opener.current = event.currentTarget;
    setEdit(action);
    setError('');
    setNotice('');
  }
  React.useLayoutEffect(() => {
    if (!edit || busy) return;
    if (!error) (label.current ?? region.current)?.focus({ preventScroll: true });
    region.current?.scrollIntoView({ block: 'center' });
  }, [edit, busy, error]);

  async function run(action: Exclude<OpenCodeAccountAction, { action: 'previewLocal' | 'add' | 'bindLocal' }>, success = '', openAdd = false) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await manageAccounts(agent, action, controller.signal, access);
      if (controller.signal.aborted) return;
      setList(result);
      setHasBindings(result.accounts.length > 0);
      if (openAdd && !disabled && canAdd && result.accounts.length < result.limit) setEdit({ action: 'add' });
      if (success) done(success);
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
      setError(code === 401 || code === 403
        ? text('请重新连接已认证的 DSH 页面，再刷新账号。', 'Reconnect to an authenticated DSH page and refresh accounts.')
        : action.action === 'list'
          ? text('账号管理暂不可用。请检查宿主插件并重试，默认通道不受影响。',
            'Account management is unavailable. Check the host plugin and retry. The default channel is unaffected.')
          : text('操作未确认。请取消编辑，等待在途任务结束后刷新账号。', 'Change unconfirmed. Cancel editing, wait for active tasks and refresh accounts.'));
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  async function checkBindings() {
    if (active.current) return;
    const check = new AbortController();
    active.current = check;
    setBusy(true);
    try {
      const found = await hasOpenCodeBindings(check.signal);
      if (check.signal.aborted) return;
      setHasBindings(found);
      if (!found && hasBindings === 'failed') setNotice(text('未找到绑定。', 'No existing bindings.'));
    } catch {
      if (!check.signal.aborted) setHasBindings('failed');
    } finally {
      if (active.current === check) { active.current = null; setBusy(false); }
    }
  }
  React.useEffect(() => {
    if (codex) void run({ action: 'list' }, '', initialAdd);
    else void checkBindings();
    return () => { active.current?.abort(); active.current = null; };
  }, [agent]);

  function confirm() {
    if (!edit || edit.action === 'add' || edit.action === 'paid' || disabled || active.current) return;
    const name = label.current?.value.trim() ?? '';
    if (edit.action === 'rename') {
      const valid = codex ? /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u : /^[\p{L}\p{N} ._()-]+$/u;
      if (!valid.test(name) || name.length > limit || /^sk-/i.test(name) ||
        list?.accounts.some(a => a.label === name && a.accountId !== row?.accountId)) {
        setError(text('请使用不重复的简短名称，以字母或数字开头。', 'Use a unique short name starting with a letter or number.'));
        label.current?.focus();
        return;
      }
    }
    const { accountId, enabled } = edit.row;
    if (edit.action === 'rename') void run({ action: 'rename', accountId, label: name }, text('已重命名。', 'Renamed.'));
    else if (edit.action === 'remove') void run({ action: 'remove', accountId }, text('已移除。请检查绑定的场景。', 'Removed. Review pinned scenarios.'));
    else void run({ action: 'setEnabled', accountId, enabled: !enabled },
      enabled ? text('已停用。', 'Disabled.') : text('已启用。', 'Enabled.'));
  }

  const rename = text('重命名', 'Rename');
  const remove = text('移除', 'Remove');
  if (!codex && hasBindings === 'failed' && !expanded && !status?.accounts?.some(a => a.explicitOnly)) {
    return <div className="dtr-local-models-row">
      <span role="status">{busy ? text('正在检查已有绑定…', 'Checking existing bindings…')
        : text('暂时无法检查已有绑定。', 'Could not check for existing bindings.')}</span>
      <button type="button" className="dtr-link" disabled={busy} onClick={checkBindings}>
        {text('重新检查绑定', 'Retry binding check')}
      </button>
    </div>;
  }
  if (!codex && !hasBindings) return notice ? <span role="status">{notice}</span> : null;
  const panel = <section className="dtr-accounts" data-accounts={agent} aria-label={text('账号管理', 'Manage accounts')}>
    <div className="dtr-local-models-row">
      <span>{text('确认后立即生效，丢弃设置草稿不会撤销。', 'Changes apply immediately and survive discarding settings drafts.')}</span>
      <button ref={refreshButton} type="button" className="dtr-link" disabled={locked}
        onClick={() => { refresh(); void run({ action: 'list' }); }}>{text('刷新账号', 'Refresh accounts')}</button>
    </div>
    <span>{codex ? text('默认沿用本机 CLI。受管账号独立登录，无需另配模型或路由。', 'The default follows your CLI. Separate sign-ins need no new model or route.')
      : text('默认免密。专用账号仅在任务或场景中点名时使用，可能产生费用。', 'No key is needed by default. Named accounts apply only when chosen for a task or scenario. Charges may apply.')}</span>
    {list?.accounts.map(account => <div key={account.accountId} className="dtr-account-row">
      <div><strong>{account.label}</strong><div>{accountState(account, live ? status?.accounts?.find(a => a.accountId === account.accountId) : undefined, zh)}</div>
        {account.local && <span>
          {account.local.source === 'login' ? text('本机 API 密钥登录', 'Local API key login') : text('本机配置密钥', 'Key in local config')}
          {' · '}<bdi>{account.local.baseURL}</bdi><br/>{account.local.models.join(zh ? '、' : ', ')}
        </span>}</div>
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
      {error && <span role="alert" className="dtr-text-warn">{error}</span>}
      <span role="status">{busy ? text('正在处理…', 'Working…') : notice}</span>
      {!codex && onOpenRouting && <button type="button" className="dtr-link" onClick={onOpenRouting}>
        {text('前往场景路由', 'Go to Scenario routing')}
      </button>}
      {codex && list && (list.accounts.length >= list.limit
        ? <span>{text('已达账号上限。请先移除不用的账号。', 'Account limit reached. Remove an unused account first.')}</span>
        : canAdd ? <button ref={addButton} type="button" className="dtr-link" disabled={disabled || busy}
            onClick={e => begin(e, { action: 'add' })}>
            {text('添加账号', 'Add account')}
          </button>
          : !error && <span>{text('请先启用并保存 Codex CLI，再刷新检测。', 'Enable and save Codex CLI, then refresh detection.')}</span>)}
    </div>}
    {edit && <div className="dtr-account-edit" ref={region} tabIndex={-1}
      onKeyDown={e => {
        if (e.key === 'Escape' && !busy) { e.stopPropagation(); e.preventDefault(); done(''); }
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); confirm(); }
      }}>
      {edit.action === 'paid' ? <OpenCodePaidModels key={status?.probedAt} row={edit.row} zh={zh} busy={busy}
        status={canGrantPaid() ? status : undefined} expiresAt={expiresAt} disabled={disabled} onCancel={() => done('')}
        onChange={action => void run(action, action.action === 'grantPaid'
          ? text('已授权 24 小时，正在刷新模型列表。', 'Authorized for 24 hours. Refreshing models.')
          : text('已撤销授权，正在刷新模型列表。', 'Authorization revoked. Refreshing models.'))} />
        : showAdd ? <CodexAccounts zh={zh} disabled={disabled || !canAdd} onFinish={(result, reason) => {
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
        {edit.action === 'rename' && <label className="dtr-field">{text('账号名称', 'Account name')}
          <input ref={label} maxLength={limit} defaultValue={row?.label} autoComplete="off" disabled={busy || disabled}/>
        </label>}
        {edit.action === 'rename' && <span>{text('只更改显示名，任务和场景绑定不变。', 'Only the display name changes. Task and scenario bindings stay intact.')}</span>}
        {edit.action === 'remove' && row?.local && <span>{text('撤销后不能续聊，绑定场景需重新选择账号。本机配置和登录保持不变。',
          'Revoking ends session access. Update pinned scenarios. Local configuration and login stay unchanged.')}</span>}
        {edit.action === 'remove' && !row?.local && <span>{text('永久移除此身份和本地凭据。原会话无法续聊，绑定场景需重新选择账号。',
          'Permanently remove this identity and local credentials. Its sessions cannot resume. Choose another account for pinned scenarios.')}</span>}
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
          <button type="button" disabled={busy || disabled} onClick={confirm}
            className={edit.action === 'remove' ? 'dtr-danger-button' : 'dtr-primary'}>
            {edit.action === 'remove' ? text('确认移除', 'Confirm removal') : text('确认', 'Confirm')}
          </button>
        </div>
      </>}
    </div>}
  </section>;
  return codex ? panel : <>
    <button type="button" className="dtr-link" data-existing-bindings aria-expanded={expanded} disabled={locked}
      onClick={() => {
        if (expanded) setList(undefined);
        else void run({ action: 'list' });
        setExpanded(!expanded);
      }}>
      {expanded ? text('收起已有绑定', 'Hide existing bindings') : text('管理已有绑定', 'Manage existing bindings')}
    </button>
    {expanded && panel}
  </>;
}
