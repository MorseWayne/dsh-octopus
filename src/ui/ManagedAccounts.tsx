import * as React from 'react';
import {
  ACCOUNT_LABEL_LIMIT,
  type AccountAction, type CodexActiveLogin, type CodexLoginMethod, type ManagedAccount,
} from '../core/local-agent-accounts.ts';
import type { AgentAccountStatus, LocalAgentStatus } from '../core/local-agents.ts';
import { AccountRequestError, codexLoginHint, manageAccounts,
  type ManagedExecutor, type ManagementList } from './account-client.ts';
import { CodexAccounts } from './CodexAccounts.tsx';

interface Props {
  agent: ManagedExecutor;
  zh: boolean;
  disabled: boolean;
  savedEnabled: boolean;
  initialAdd: boolean;
  activeCodexLogin?: CodexActiveLogin | null | undefined;
  onCodexActiveChange?: ((active: CodexActiveLogin | null) => void) | undefined;
  live: boolean;
  status: LocalAgentStatus | undefined;
  bindings(accountId: string): string[];
  refresh(): void;
}

type Edit =
  | { action: 'rename' | 'remove' | 'setEnabled'; row: ManagementList['accounts'][number] }
  | { action: 'codexLogin'; method: CodexLoginMethod };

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

export function ManagedAccounts({ agent, zh, disabled, savedEnabled, live, status, bindings, refresh,
  initialAdd, activeCodexLogin, onCodexActiveChange }: Props) {
  const text = (cn: string, en: string) => zh ? cn : en;
  const [list, setList] = React.useState<ManagementList>();
  const [busy, setBusy] = React.useState(false);
  const [edit, setEdit] = React.useState<Edit>();
  const [notice, setNotice] = React.useState('');
  const [error, setError] = React.useState('');
  const active = React.useRef<AbortController | null>(null);
  const opener = React.useRef<HTMLButtonElement | null>(null);
  const addButton = React.useRef<HTMLButtonElement | null>(null);
  const region = React.useRef<HTMLDivElement>(null);
  const feedback = React.useRef<HTMLDivElement>(null);
  const label = React.useRef<HTMLInputElement>(null);
  const refreshButton = React.useRef<HTMLButtonElement>(null);
  const canAddCodex = !!status?.command && savedEnabled;
  const slotTakenByOther = Boolean(activeCodexLogin && activeCodexLogin.target !== 'managed');
  const resumedManagedLogin = activeCodexLogin?.target === 'managed' ? activeCodexLogin : undefined;
  const showCodexLogin = edit?.action === 'codexLogin' || Boolean(resumedManagedLogin);
  const codexLoginMethod: CodexLoginMethod = resumedManagedLogin
    ? resumedManagedLogin.method
    : edit?.action === 'codexLogin'
      ? edit.method
      : 'oauth';
  const row = edit && 'row' in edit ? edit.row : undefined;
  const affected = row && (edit?.action === 'remove' || (edit?.action === 'setEnabled' && row.enabled))
    ? bindings(row.accountId) : [];
  const locked = busy || !!edit || Boolean(resumedManagedLogin);

  const restoreFocus = React.useRef<'codexLogin' | 'opener' | null>(null);
  function done(message: string) {
    restoreFocus.current = edit?.action === 'codexLogin' ? edit.action : 'opener';
    setEdit(undefined);
    setError('');
    setNotice(message);
  }
  React.useLayoutEffect(() => {
    if (busy || edit || !restoreFocus.current) return;
    const trigger = restoreFocus.current === 'codexLogin' ? addButton.current : opener.current;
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

  async function run(action: AccountAction, success = '', openAdd = false) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await manageAccounts(agent, action, controller.signal);
      if (controller.signal.aborted) return;
      setList(result);
      if (openAdd && !disabled && canAddCodex && !slotTakenByOther && result.accounts.length < result.limit) {
        setEdit({ action: 'codexLogin', method: 'oauth' });
      }
      if (success) done(success);
      if (action.action !== 'list') refresh();
    } catch (cause) {
      if (controller.signal.aborted) return;
      const code = cause instanceof AccountRequestError ? cause.status : 0;
      if (action.action === 'list' || code === 401 || code === 403) setList(undefined);
      setError(code === 401 || code === 403
        ? text('请重新连接已认证的 DSH 页面，再刷新列表。', 'Reconnect to an authenticated DSH page and refresh the list.')
        : action.action === 'list'
          ? text('列表暂不可用。请检查宿主插件并重试，默认通道不受影响。',
            'The list is unavailable. Check the host plugin and retry. The default channel is unaffected.')
          : text('操作未确认。请取消编辑，等待在途任务结束后刷新列表。', 'Change unconfirmed. Cancel editing, wait for active tasks and refresh the list.'));
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  React.useEffect(() => {
    void run({ action: 'list' }, '', initialAdd);
    return () => { active.current?.abort(); active.current = null; };
  }, [agent]);

  function confirm() {
    if (!edit || edit.action === 'codexLogin' || disabled || active.current) return;
    const name = label.current?.value.trim() ?? '';
    if (edit.action === 'rename') {
      const valid = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u;
      if (!valid.test(name) || name.length > ACCOUNT_LABEL_LIMIT || /^sk-/i.test(name) ||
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
  return <section className="dtr-accounts" data-accounts={agent}
    aria-label={text('账号管理', 'Manage accounts')}>
    <div className="dtr-local-models-row">
      <span>{text('确认后立即生效，丢弃设置草稿不会撤销。', 'Changes apply immediately and survive discarding settings drafts.')}</span>
      <button ref={refreshButton} type="button" className="dtr-link" disabled={locked}
        onClick={() => { refresh(); void run({ action: 'list' }); }}>{text('刷新账号', 'Refresh accounts')}</button>
    </div>
    <span>{text('受管账号独立登录，无需另配模型或路由。', 'Managed accounts sign in separately and need no new model or route.')}</span>
    {list?.accounts.map(account => <div key={account.accountId} className="dtr-account-row">
      <div><strong>{account.label}</strong><div>{
        accountState(account, live ? status?.accounts?.find(a => a.accountId === account.accountId) : undefined, zh)
      }</div></div>
      <div className="dtr-controls" role="group" aria-label={account.label}>
        <button type="button" disabled={locked || disabled || account.busy} onClick={e => begin(e, { action: 'setEnabled', row: account })}>
          {account.enabled ? text('停用', 'Disable') : text('启用', 'Enable')}</button>
        <button type="button" className="dtr-link" disabled={locked || disabled || account.busy}
          onClick={e => begin(e, { action: 'rename', row: account })}>{rename}</button>
        <button type="button" className="dtr-link" disabled={locked || disabled || account.busy}
          onClick={e => begin(e, { action: 'remove', row: account })}>{remove}</button>
      </div>
    </div>)}
    {!edit && !resumedManagedLogin && <div ref={feedback} className="dtr-account-feedback">
      {error && <span role="alert" className="dtr-text-warn">{error}</span>}
      <span role="status">{busy ? text('正在处理…', 'Working…') : notice}</span>
      {list && (list.accounts.length >= list.limit
        ? <span>{text('已达账号上限。请先移除不用的账号。', 'Account limit reached. Remove an unused account first.')}</span>
        : canAddCodex ? <>
            <button ref={addButton} type="button" className="dtr-link" disabled={disabled || busy || slotTakenByOther}
              onClick={e => begin(e, { action: 'codexLogin', method: 'oauth' })}>
              {text('添加账号', 'Add account')}
            </button>
            {slotTakenByOther && (
              <span className="dtr-muted">
                {text('独立目录正在进行登录，请先完成或取消后再添加受管账号。', 'An isolated Codex sign-in is in progress. Finish or cancel it before adding a managed account.')}
              </span>
            )}
          </>
          : !error && <span>{text('请先启用并保存 Codex CLI，再刷新检测。', 'Enable and save Codex CLI, then refresh detection.')}</span>)}
    </div>}
    {(edit || showCodexLogin) && <div className="dtr-account-edit" ref={region} tabIndex={-1}
      onKeyDown={e => {
        if (e.key === 'Escape' && !busy && !resumedManagedLogin) { e.stopPropagation(); e.preventDefault(); done(''); }
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); confirm(); }
      }}>
      {showCodexLogin ? <>
        {!resumedManagedLogin && (
          <div className="dtr-controls" role="group" aria-label={text('选择登录方式', 'Choose sign-in method')}>
            <button
              type="button"
              className={codexLoginMethod === 'oauth' ? 'dtr-primary' : undefined}
              aria-pressed={codexLoginMethod === 'oauth'}
              disabled={disabled || !canAddCodex || slotTakenByOther}
              onClick={() => setEdit({ action: 'codexLogin', method: 'oauth' })}
            >
              {text('OpenAI 网页登录（OAuth）', 'Sign in with OpenAI (OAuth)')}
            </button>
            <button
              type="button"
              className={codexLoginMethod === 'deviceCode' ? 'dtr-primary' : undefined}
              aria-pressed={codexLoginMethod === 'deviceCode'}
              disabled={disabled || !canAddCodex || slotTakenByOther}
              onClick={() => setEdit({ action: 'codexLogin', method: 'deviceCode' })}
            >
              {text('设备码登录', 'Device code')}
            </button>
          </div>
        )}
        <CodexAccounts
          key={codexLoginMethod}
          zh={zh}
          target="managed"
          method={codexLoginMethod}
          disabled={disabled || !canAddCodex || slotTakenByOther}
          initialActive={resumedManagedLogin}
          onActiveChange={onCodexActiveChange}
          onFinish={(result, reason) => {
            done(result === 'succeeded' ? text('登录成功，已启用。', 'Signed in and enabled.') : result === 'cancelled' ? text('已取消登录。', 'Sign-in cancelled.') : '');
            if (reason) setError(codexLoginHint(reason, zh));
            else if (result === 'succeeded') {
              refresh();
              void run({ action: 'list' }, text('登录成功，已启用。', 'Signed in and enabled.'));
            } else if (result !== 'cancelled') setError(result === 'expired'
              ? text('登录会话已过期，请重新添加。', 'Sign-in session expired. Add the account again.')
              : text('未确认登录。请刷新账号，检查 CLI 和重复身份后重试。', 'Sign-in unconfirmed. Refresh accounts, check the CLI and avoid duplicate identities.'));
          }}
        />
      </> : edit && <>
        {row && <strong>{row.label}</strong>}
        {edit.action === 'rename' && <label className="dtr-field">{text('账号名称', 'Account name')}
          <input ref={label} maxLength={ACCOUNT_LABEL_LIMIT} defaultValue={row?.label} autoComplete="off" disabled={busy || disabled}/>
        </label>}
        {edit.action === 'rename' && <span>{text('只更改显示名，任务和场景绑定不变。', 'Only the display name changes. Task and scenario bindings stay intact.')}</span>}
        {edit.action === 'remove' && <span>{text('永久移除此身份和本地凭据。原会话无法续聊，请更新受影响的场景。',
          'Permanently remove this identity and local credentials. Its sessions cannot resume. Update pinned scenarios.')}</span>}
        {edit.action === 'remove' && <span>{
          text('同时删除此账号的本地 Codex 会话文件，本机 CLI 不受影响。', 'This also deletes its local Codex sessions. Your default CLI stays unchanged.')
        }</span>}
        {edit.action === 'setEnabled' && <span>{edit.row.enabled
          ? text('停用期间，依赖此身份的场景和旧会话无法继续。', 'Pinned scenarios and existing sessions cannot use this identity until it is enabled again.')
          : text('恢复此身份的派单和原会话续聊。', 'Allow tasks and existing sessions to use this identity again.')}</span>}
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
}
