import * as React from 'react';
import type { AccountHealthSnapshot, StatusSnapshot } from '../../../core/agy-types.ts';
import {
  ActionButton,
  Field,
  NoticeBanner,
  QuotaBar,
  SectionHeader,
  StatusDot,
  Surface,
  formatCompactTokens,
  type Tone,
} from '../../design/primitives.tsx';
import {
  bucketDisplay,
  lowQuotaWarnings,
  summarizeAccountLastError,
} from '../../store/agy/account-display.ts';
import {
  addManagedAccount,
  cancelAccountLogin,
  copyToClipboard,
  prepareManualEnterpriseLogin,
  refreshAccountAuth,
  removeManagedAccount,
  resetAccountUsage,
  runEnvironmentCheck,
  selectActiveAccount,
  startAgyInstall,
  startPersonalAccountLogin,
  submitAccountLoginCode,
  updateManagedAccount,
} from '../../store/agy/panel-actions.ts';

export interface AgyAccountsTabProps {
  status: StatusSnapshot | null;
  locale: 'zh' | 'en';
  focusHint?: 'accounts' | 'add-personal' | 'env-check' | 'install' | undefined;
  onStatusUpdate(next: StatusSnapshot): void;
}

function accountTone(acc: AccountHealthSnapshot, now: number): Tone {
  if (!acc.enabled) return 'neutral';
  if (acc.tosBlocked || acc.verificationRequired || acc.authStatus === 'not_logged_in') return 'danger';
  if (lowQuotaWarnings(acc.quota, now).length > 0) return 'warn';
  return acc.authStatus === 'logged_in' ? 'ok' : 'neutral';
}

function accountStateText(acc: AccountHealthSnapshot, zh: boolean): string {
  if (!acc.enabled) return zh ? '已停用' : 'Disabled';
  if (acc.tosBlocked) return zh ? '风控隔离' : 'TOS blocked';
  if (acc.verificationRequired) return zh ? '需验证' : 'Verification required';
  if (acc.authStatus === 'logged_in') return zh ? '已登录' : 'Signed in';
  if (acc.authStatus === 'not_logged_in') return zh ? '未登录' : 'Signed out';
  return zh ? '状态未知' : 'Unknown';
}

function extractQuotaBars(acc: AccountHealthSnapshot, now: number) {
  const out: Array<{ key: string; label: string; remainingPercent: number; detail?: string | undefined }> = [];
  for (const [family, state] of Object.entries(acc.families ?? {})) {
    if (!state) continue;
    for (const [winKey, labelSuffix] of [['fiveHour', '5h'], ['sevenDay', '7d']] as const) {
      const bucket = state[winKey];
      if (!bucket) continue;
      if (bucket.resetAt !== undefined && bucket.resetAt <= now) continue;
      out.push({
        key: `${family}:${winKey}`,
        label: `${family} (${labelSuffix})`,
        remainingPercent: Math.round(bucket.remainingFraction * 100),
        detail: bucketDisplay(bucket, now),
      });
    }
  }
  return out;
}

export function AgyAccountsTab({ status, locale, focusHint, onStatusUpdate }: AgyAccountsTabProps) {
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const now = Date.now();

  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<{ tone: Tone; text: string } | null>(null);
  const [addingKind, setAddingKind] = React.useState<'personal' | 'enterprise' | null>(null);
  const [newLabel, setNewLabel] = React.useState('');
  const [enterpriseProject, setEnterpriseProject] = React.useState('');
  const [authCode, setAuthCode] = React.useState('');
  const [confirmRemoveId, setConfirmRemoveId] = React.useState<string | null>(null);
  const [confirmResetUsage, setConfirmResetUsage] = React.useState(false);

  const addPersonalBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const envCheckBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const installBtnRef = React.useRef<HTMLButtonElement | null>(null);

  React.useEffect(() => {
    if (focusHint === 'add-personal') {
      setAddingKind('personal');
      addPersonalBtnRef.current?.focus({ preventScroll: true });
    } else if (focusHint === 'env-check') {
      envCheckBtnRef.current?.focus({ preventScroll: true });
    } else if (focusHint === 'install') {
      installBtnRef.current?.focus({ preventScroll: true });
    }
  }, [focusHint]);

  const accounts = status?.accounts ?? [];
  const activeLogin = status?.activeLogin ?? null;
  const envSnap = status?.environment;
  const binFound = Boolean(envSnap?.agyFound || status?.agentVersion || status?.config.agyBin);
  const installing = envSnap?.installTask?.state === 'running';

  async function handleAddPersonal(e: React.FormEvent) {
    e.preventDefault();
    const label = newLabel.trim() || t('个人账号', 'Personal Account');
    setBusyId('add');
    setNotice(null);
    const created = await addManagedAccount({ label });
    if (!created.ok || !created.account) {
      setBusyId(null);
      setNotice({ tone: 'danger', text: created.error ?? t('创建账号失败', 'Failed to create account') });
      return;
    }
    if (created.status) onStatusUpdate(created.status);
    const started = await startPersonalAccountLogin({ accountId: created.account.id });
    setBusyId(null);
    if (started.status) onStatusUpdate(started.status);
    if (!started.ok) {
      setNotice({ tone: 'warn', text: started.error ?? t('账号已创建，请点击登录完成授权', 'Account created; click Sign in to authorize') });
    } else {
      setNotice({ tone: 'ok', text: t('已发起个人账号 OAuth 登录，请在浏览器完成授权', 'Started OAuth sign-in; complete authorization in your browser') });
      setAddingKind(null);
      setNewLabel('');
    }
  }

  async function handlePrepareEnterprise(e: React.FormEvent) {
    e.preventDefault();
    setBusyId('add-ent');
    setNotice(null);
    const res = await prepareManualEnterpriseLogin({
      label: newLabel.trim() || t('企业账号', 'Enterprise Account'),
      gcpProjectId: enterpriseProject.trim(),
      gcpLocation: 'global',
    });
    setBusyId(null);
    if (res.status) onStatusUpdate(res.status);
    if (!res.ok) {
      setNotice({ tone: 'danger', text: res.error ?? t('准备企业登录失败', 'Failed to prepare enterprise login') });
    } else {
      setNotice({ tone: 'ok', text: t('已生成企业账号隔离目录，请按终端提示完成认证后点击刷新状态', 'Prepared enterprise account store; finish CLI login then refresh status') });
      setAddingKind(null);
      setNewLabel('');
      setEnterpriseProject('');
    }
  }

  async function handleSubmitCode(accountId: string) {
    if (!authCode.trim()) return;
    setBusyId(`code:${accountId}`);
    const res = await submitAccountLoginCode(accountId, authCode.trim());
    setBusyId(null);
    if (res.status) onStatusUpdate(res.status);
    if (res.ok) {
      setAuthCode('');
      setNotice({ tone: 'ok', text: t('授权码已提交，正在确认登录状态', 'Authorization submitted') });
    } else {
      setNotice({ tone: 'danger', text: res.error ?? t('授权码提交失败', 'Failed to submit code') });
    }
  }

  async function handleEnvCheck() {
    setBusyId('env-check');
    const res = await runEnvironmentCheck();
    setBusyId(null);
    if (res.status) onStatusUpdate(res.status);
    setNotice({
      tone: res.ok ? 'ok' : 'danger',
      text: res.ok ? t('环境检测完成', 'Environment check completed') : (res.error ?? t('环境检测失败', 'Environment check failed')),
    });
  }

  async function handleInstall() {
    setBusyId('install');
    const res = await startAgyInstall({ action: 'install' });
    setBusyId(null);
    if (res.status) onStatusUpdate(res.status);
    setNotice({
      tone: res.ok ? 'ok' : 'danger',
      text: res.ok ? t('已启动内置 AGY 安装任务', 'Started AGY installation') : (res.error ?? t('启动安装失败', 'Failed to start install')),
    });
  }

  return (
    <div className="oct-ds-root">
      {(!binFound || status?.lastError) ? (
        <NoticeBanner
          tone={binFound ? 'warn' : 'danger'}
          action={
            <div className="oct-ds-inline">
              <ActionButton ref={envCheckBtnRef} size="sm" disabled={busyId !== null} onClick={handleEnvCheck}>
                {t('环境自检', 'Check environment')}
              </ActionButton>
              {!binFound ? (
                <ActionButton
                  ref={installBtnRef}
                  size="sm"
                  tone="primary"
                  disabled={busyId !== null || installing}
                  onClick={handleInstall}
                >
                  {installing ? t('安装中…', 'Installing…') : t('一键安装 AGY', 'Install AGY')}
                </ActionButton>
              ) : null}
            </div>
          }
        >
          <div>
            <strong>{binFound ? t('AGY 运行状态提示', 'AGY runtime notice') : t('未检测到 agy 可执行文件', 'agy executable not detected')}</strong>
            {status?.lastError ? <div className="oct-ds-hint">{status.lastError}</div> : null}
          </div>
        </NoticeBanner>
      ) : null}

      {notice ? <NoticeBanner tone={notice.tone}>{notice.text}</NoticeBanner> : null}

      {activeLogin ? (
        <Surface>
          <SectionHeader
            title={t('正在登录账号', 'Account sign-in in progress')}
            description={`${activeLogin.accountLabel || activeLogin.accountId} · ${activeLogin.state}`}
            actions={
              <ActionButton
                size="sm"
                tone="danger"
                disabled={busyId !== null}
                onClick={async () => {
                  setBusyId('cancel-login');
                  const res = await cancelAccountLogin(activeLogin.accountId);
                  setBusyId(null);
                  if (res.status) onStatusUpdate(res.status);
                }}
              >
                {t('取消登录', 'Cancel')}
              </ActionButton>
            }
          />
          {activeLogin.authUrl ? (
            <div className="oct-ds-inline">
              <a href={activeLogin.authUrl} target="_blank" rel="noreferrer" className="oct-ds-btn" data-tone="primary" data-size="sm">
                {t('打开授权页', 'Open authorization page')}
              </a>
              <ActionButton size="sm" onClick={() => void copyToClipboard(activeLogin.authUrl!)}>
                {t('复制链接', 'Copy URL')}
              </ActionButton>
            </div>
          ) : null}
          {activeLogin.state === 'awaiting_code' ? (
            <div className="oct-ds-row">
              <input
                className="oct-ds-input oct-ds-mono"
                style={{ flex: '1 1 240px' }}
                placeholder={t('粘贴回调链接或授权码…', 'Paste callback URL or authorization code…')}
                value={authCode}
                onChange={e => setAuthCode(e.target.value)}
              />
              <ActionButton
                tone="primary"
                size="sm"
                disabled={!authCode.trim() || busyId !== null}
                onClick={() => void handleSubmitCode(activeLogin.accountId)}
              >
                {t('提交授权', 'Submit')}
              </ActionButton>
            </div>
          ) : null}
          {activeLogin.message ? <div className="oct-ds-hint" style={{ color: activeLogin.state === 'failed' ? 'var(--oct-danger)' : undefined }}>{activeLogin.message}</div> : null}
        </Surface>
      ) : null}

      <SectionHeader
        title={t('AGY 托管账号与额度', 'Managed AGY Accounts & Quotas')}
        description={t(
          '统一管理个人与企业账号、实时查看 5h / 7d 分组额度并由路由器自动择优调度。',
          'Manage personal and enterprise accounts, track 5h / 7d model-group quotas, and let Octopus route automatically.',
        )}
        actions={
          <div className="oct-ds-inline">
            <ActionButton
              ref={addPersonalBtnRef}
              tone="primary"
              size="sm"
              disabled={busyId !== null || !binFound}
              onClick={() => setAddingKind(k => (k === 'personal' ? null : 'personal'))}
            >
              {t('添加个人账号', 'Add personal account')}
            </ActionButton>
            <ActionButton
              size="sm"
              disabled={busyId !== null}
              onClick={() => setAddingKind(k => (k === 'enterprise' ? null : 'enterprise'))}
            >
              {t('添加企业账号', 'Add enterprise account')}
            </ActionButton>
            <ActionButton size="sm" disabled={busyId !== null} onClick={handleEnvCheck}>
              {t('刷新环境', 'Check env')}
            </ActionButton>
          </div>
        }
      />

      {addingKind === 'personal' ? (
        <Surface>
          <form className="oct-ds-stack" onSubmit={handleAddPersonal}>
            <Field label={t('账号备注名', 'Account label')}>
              <input
                className="oct-ds-input"
                value={newLabel}
                onChange={e => setNewLabel(e.target.value)}
                placeholder={t('例如：主力 Google 账号', 'e.g. Primary Google account')}
              />
            </Field>
            <div className="oct-ds-inline">
              <ActionButton type="submit" tone="primary" size="sm" disabled={busyId !== null}>
                {t('创建并发起 OAuth 登录', 'Create & sign in')}
              </ActionButton>
              <ActionButton size="sm" onClick={() => setAddingKind(null)}>
                {t('取消', 'Cancel')}
              </ActionButton>
            </div>
          </form>
        </Surface>
      ) : null}

      {addingKind === 'enterprise' ? (
        <Surface>
          <form className="oct-ds-stack" onSubmit={handlePrepareEnterprise}>
            <div className="oct-ds-grid">
              <Field label={t('账号备注名', 'Account label')}>
                <input
                  className="oct-ds-input"
                  value={newLabel}
                  onChange={e => setNewLabel(e.target.value)}
                  placeholder={t('例如：工作区企业账号', 'e.g. Workspace Enterprise')}
                />
              </Field>
              <Field label={t('GCP Project ID', 'GCP Project ID')}>
                <input
                  className="oct-ds-input oct-ds-mono"
                  value={enterpriseProject}
                  onChange={e => setEnterpriseProject(e.target.value)}
                  placeholder="my-gcp-project"
                />
              </Field>
            </div>
            <div className="oct-ds-inline">
              <ActionButton type="submit" tone="primary" size="sm" disabled={busyId !== null || !enterpriseProject.trim()}>
                {t('准备企业账号隔离目录', 'Prepare enterprise store')}
              </ActionButton>
              <ActionButton size="sm" onClick={() => setAddingKind(null)}>
                {t('取消', 'Cancel')}
              </ActionButton>
            </div>
          </form>
        </Surface>
      ) : null}

      {accounts.length === 0 ? (
        <Surface>
          <div className="oct-ds-hint">
            {t('尚未配置 AGY 托管账号。点击上方「添加个人账号」或「添加企业账号」开始。', 'No AGY accounts configured yet. Add a personal or enterprise account above to get started.')}
          </div>
        </Surface>
      ) : (
        <div className="oct-ds-grid">
          {accounts.map(acc => {
            const bars = extractQuotaBars(acc, now);
            const tone = accountTone(acc, now);
            const isRemoving = confirmRemoveId === acc.id;
            const errSummary = summarizeAccountLastError(acc);
            return (
              <Surface key={acc.id}>
                <div className="oct-ds-row">
                  <div className="oct-ds-inline">
                    <StatusDot tone={tone} />
                    <strong>{acc.label}</strong>
                    {acc.isPreferred ? <span className="oct-ds-hint">· {t('首选', 'Preferred')}</span> : null}
                  </div>
                  <span className="oct-ds-hint">{accountStateText(acc, zh)}</span>
                </div>

                {acc.email ? <div className="oct-ds-hint oct-ds-mono">{acc.email}</div> : null}

                {bars.length > 0 ? (
                  <div className="oct-ds-stack" style={{ gap: 6 }}>
                    {bars.map(bar => (
                      <QuotaBar
                        key={bar.key}
                        label={bar.label}
                        remainingPercent={bar.remainingPercent}
                        detail={bar.detail}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="oct-ds-hint">{t('暂未采样到模型组额度', 'Quota not sampled yet')}</div>
                )}

                {errSummary ? (
                  <div className="oct-ds-hint" style={{ color: 'var(--oct-danger)' }}>{errSummary}</div>
                ) : null}

                <div className="oct-ds-inline">
                  {!acc.isPreferred && acc.enabled ? (
                    <ActionButton
                      size="sm"
                      disabled={busyId !== null}
                      onClick={async () => {
                        setBusyId(`pref:${acc.id}`);
                        const res = await selectActiveAccount(acc.id);
                        setBusyId(null);
                        if (res.status) onStatusUpdate(res.status);
                      }}
                    >
                      {t('设为首选', 'Set preferred')}
                    </ActionButton>
                  ) : null}
                  <ActionButton
                    size="sm"
                    disabled={busyId !== null}
                    onClick={async () => {
                      setBusyId(`relogin:${acc.id}`);
                      const res = await startPersonalAccountLogin({ accountId: acc.id });
                      setBusyId(null);
                      if (res.status) onStatusUpdate(res.status);
                      if (!res.ok) setNotice({ tone: 'danger', text: res.error ?? t('登录启动失败', 'Failed to start login') });
                    }}
                  >
                    {acc.authStatus === 'logged_in' ? t('重新登录', 'Re-login') : t('登录', 'Sign in')}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    disabled={busyId !== null}
                    onClick={async () => {
                      setBusyId(`refresh:${acc.id}`);
                      const res = await refreshAccountAuth(acc.id);
                      setBusyId(null);
                      if (res.status) onStatusUpdate(res.status);
                    }}
                  >
                    {t('刷新状态', 'Refresh')}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    disabled={busyId !== null}
                    onClick={async () => {
                      setBusyId(`toggle:${acc.id}`);
                      const res = await updateManagedAccount({ accountId: acc.id, enabled: !acc.enabled });
                      setBusyId(null);
                      if (res.status) onStatusUpdate(res.status);
                    }}
                  >
                    {acc.enabled ? t('停用', 'Disable') : t('启用', 'Enable')}
                  </ActionButton>
                  {isRemoving ? (
                    <>
                      <ActionButton
                        size="sm"
                        tone="danger"
                        disabled={busyId !== null}
                        onClick={async () => {
                          setBusyId(`rm:${acc.id}`);
                          const res = await removeManagedAccount(acc.id);
                          setBusyId(null);
                          setConfirmRemoveId(null);
                          if (res.status) onStatusUpdate(res.status);
                        }}
                      >
                        {t('确认删除', 'Confirm remove')}
                      </ActionButton>
                      <ActionButton size="sm" onClick={() => setConfirmRemoveId(null)}>
                        {t('取消', 'Cancel')}
                      </ActionButton>
                    </>
                  ) : (
                    <ActionButton size="sm" tone="danger" disabled={busyId !== null} onClick={() => setConfirmRemoveId(acc.id)}>
                      {t('移除', 'Remove')}
                    </ActionButton>
                  )}
                </div>
              </Surface>
            );
          })}
        </div>
      )}

      {status?.accountUsage ? (
        <Surface flat>
          <div className="oct-ds-row">
            <div className="oct-ds-inline">
              <strong>{t('累计用量统计', 'Usage summary')}</strong>
              <span className="oct-ds-hint oct-ds-num">
                {t('今日', 'Today')}: {formatCompactTokens(status.accountUsage.today.totals.inputTokens + status.accountUsage.today.totals.outputTokens)} tokens
                {' · '}
                {t('近 7 天', '7d')}: {formatCompactTokens(status.accountUsage.last7Days.totals.inputTokens + status.accountUsage.last7Days.totals.outputTokens)} tokens
              </span>
            </div>
            {confirmResetUsage ? (
              <div className="oct-ds-inline">
                <ActionButton
                  size="sm"
                  tone="danger"
                  disabled={busyId !== null}
                  onClick={async () => {
                    setBusyId('reset-usage');
                    const res = await resetAccountUsage();
                    setBusyId(null);
                    setConfirmResetUsage(false);
                    if (res.status) onStatusUpdate(res.status);
                    if (!res.ok) setNotice({ tone: 'danger', text: res.error ?? t('清空失败', 'Reset failed') });
                  }}
                >
                  {t('确认清空', 'Confirm reset')}
                </ActionButton>
                <ActionButton size="sm" onClick={() => setConfirmResetUsage(false)}>
                  {t('取消', 'Cancel')}
                </ActionButton>
              </div>
            ) : (
              <ActionButton size="sm" onClick={() => setConfirmResetUsage(true)}>
                {t('清空统计', 'Reset stats')}
              </ActionButton>
            )}
          </div>
        </Surface>
      ) : null}
    </div>
  );
}
