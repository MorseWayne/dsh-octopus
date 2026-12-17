import * as React from 'react';
import { isAgyAccountAuthenticated } from '../../../core/agy-account-routing.ts';
import type { AccountHealthSnapshot, QuotaBucketState, StatusSnapshot } from '../../../core/agy-types.ts';
import {
  ActionButton,
  Field,
  NoticeBanner,
  QuotaBar,
  SectionHeader,
  StatusDot,
  Surface,
  formatCompactTokens,
  formatShortTime,
  type Tone,
} from '../../design/primitives.tsx';
import {
  AUTO_QUOTA_RETRY_COOLDOWN_MS,
  AUTO_QUOTA_TTL_MS,
  bucketDisplay,
  formatBucketResetAt,
  lowQuotaWarnings,
  nextAccountExpiry,
  requestAccountAction,
  shouldAutoFetchQuota,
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
  onAccountsChanged?: (() => void) | undefined;
}

function accountTone(acc: AccountHealthSnapshot, now: number): Tone {
  if (!acc.enabled) return 'neutral';
  if (acc.tosBlocked || acc.verificationRequired || acc.authStatus === 'not_logged_in') return 'danger';
  if (lowQuotaWarnings(acc.quota, now).length > 0) return 'warn';
  return isAgyAccountAuthenticated(acc) ? 'ok' : 'neutral';
}

function accountStateText(acc: AccountHealthSnapshot, zh: boolean): string {
  if (!acc.enabled) return zh ? '已停用' : 'Disabled';
  if (acc.tosBlocked) return zh ? '风控隔离' : 'TOS blocked';
  if (acc.verificationRequired) return zh ? '需验证' : 'Verification required';
  if (isAgyAccountAuthenticated(acc)) return zh ? '已登录' : 'Signed in';
  if (acc.authStatus === 'not_logged_in') return zh ? '未登录' : 'Signed out';
  return zh ? '状态未知' : 'Unknown';
}

interface QuotaBarEntry {
  key: string;
  label: string;
  remainingPercent: number;
  valueText: string;
  detail?: string | undefined;
  detailTitle?: string | undefined;
}

function extractQuotaBars(acc: AccountHealthSnapshot, now: number, locale: 'zh' | 'en'): QuotaBarEntry[] {
  const out: QuotaBarEntry[] = [];
  const pushBucket = (
    keyPrefix: string,
    name: string,
    winKey: 'fiveHour' | 'sevenDay',
    labelSuffix: '5h' | '7d',
    bucket: QuotaBucketState | undefined,
  ) => {
    if (!bucket) return;
    const expired = bucket.resetAt != null && bucket.resetAt <= now;
    const resetInfo = formatBucketResetAt(bucket.resetAt, now, locale);
    const pct = Number.isFinite(bucket.remainingFraction) ? bucket.remainingFraction * 100 : 0;
    out.push({
      key: `${keyPrefix}:${winKey}`,
      label: `${name} (${labelSuffix})`,
      remainingPercent: pct,
      valueText: expired ? '—' : bucketDisplay(bucket, now),
      detail: resetInfo?.text,
      detailTitle: resetInfo?.title,
    });
  };

  const groups = acc.quota?.groups;
  if (groups && groups.length > 0) {
    groups.forEach((group, idx) => {
      pushBucket(`group:${idx}:${group.name}`, group.name, 'fiveHour', '5h', group.fiveHour);
      pushBucket(`group:${idx}:${group.name}`, group.name, 'sevenDay', '7d', group.sevenDay);
    });
    return out;
  }

  for (const [family, state] of Object.entries(acc.families ?? {})) {
    if (!state) continue;
    pushBucket(`family:${family}`, family, 'fiveHour', '5h', state.fiveHour);
    pushBucket(`family:${family}`, family, 'sevenDay', '7d', state.sevenDay);
  }
  return out;
}

export function AgyAccountsTab({ status, locale, focusHint, onStatusUpdate, onAccountsChanged }: AgyAccountsTabProps) {
  const zh = locale === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [now, setNow] = React.useState(() => Date.now());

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
  const mountedRef = React.useRef(true);
  const autoQuotaInFlightRef = React.useRef<Set<string>>(new Set());
  const autoQuotaCooldownRef = React.useRef<Map<string, number>>(new Map());
  const onStatusUpdateRef = React.useRef(onStatusUpdate);
  onStatusUpdateRef.current = onStatusUpdate;
  const onAccountsChangedRef = React.useRef(onAccountsChanged);
  onAccountsChangedRef.current = onAccountsChanged;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const accounts = React.useMemo(() => status?.accounts ?? [], [status?.accounts]);
  const activeLogin = status?.activeLogin ?? null;
  const envSnap = status?.environment;
  const binFound = Boolean(envSnap?.agyFound || status?.agentVersion || status?.config.agyBin);
  const installing = envSnap?.installTask?.state === 'running';

  React.useEffect(() => {
    let earliest: number | undefined;
    for (const acc of accounts) {
      const exp = nextAccountExpiry(acc, now);
      if (exp !== undefined && (earliest === undefined || exp < earliest)) {
        earliest = exp;
      }
    }
    if (earliest === undefined) return;
    const delay = Math.max(50, Math.min(earliest - Date.now() + 50, 2_147_483_647));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [accounts, now]);

  React.useEffect(() => {
    if (typeof window === 'undefined' || !status?.enabled) return;
    const currentNow = Date.now();
    const agyFound = Boolean(envSnap?.agyFound ?? binFound);
    const due = accounts.filter(acc => {
      if (autoQuotaInFlightRef.current.has(acc.id)) return false;
      const retryAfter = autoQuotaCooldownRef.current.get(acc.id) ?? 0;
      if (retryAfter > currentNow) return false;
      return shouldAutoFetchQuota(acc, currentNow, agyFound, AUTO_QUOTA_TTL_MS);
    });
    if (due.length === 0) return;

    for (const acc of due) {
      autoQuotaInFlightRef.current.add(acc.id);
      void requestAccountAction('refresh', acc.id, fetch, { maxAgeMs: AUTO_QUOTA_TTL_MS })
        .then(next => {
          const updatedAcc = next.accounts.find(a => a.id === acc.id);
          const refreshedAt = Date.now();
          if (updatedAcc && shouldAutoFetchQuota(updatedAcc, refreshedAt, agyFound, AUTO_QUOTA_TTL_MS)) {
            autoQuotaCooldownRef.current.set(acc.id, refreshedAt + AUTO_QUOTA_RETRY_COOLDOWN_MS);
          } else {
            autoQuotaCooldownRef.current.delete(acc.id);
          }
          if (mountedRef.current) {
            setNow(refreshedAt);
            onStatusUpdateRef.current(next);
            onAccountsChangedRef.current?.();
          }
        })
        .catch((err: unknown) => {
          autoQuotaCooldownRef.current.set(acc.id, Date.now() + AUTO_QUOTA_RETRY_COOLDOWN_MS);
          const errStatus = (err as { status?: StatusSnapshot | undefined } | null)?.status;
          if (mountedRef.current && errStatus) {
            onStatusUpdateRef.current(errStatus);
          }
        })
        .finally(() => {
          autoQuotaInFlightRef.current.delete(acc.id);
        });
    }
  }, [accounts, binFound, envSnap?.agyFound, status?.enabled]);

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
    onAccountsChanged?.();
    const started = await startPersonalAccountLogin({ accountId: created.account.id });
    setBusyId(null);
    if (started.status) onStatusUpdate(started.status);
    if (!started.ok) {
      setNotice({ tone: 'warn', text: started.error ?? t('账号已创建，请点击登录完成授权', 'Account created; click Sign in to authorize') });
    } else {
      onAccountsChanged?.();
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
      onAccountsChanged?.();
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
      onAccountsChanged?.();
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
    if (res.ok) onAccountsChanged?.();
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
                  if (res.ok) onAccountsChanged?.();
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
            const bars = extractQuotaBars(acc, now, locale);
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
                        valueText={bar.valueText}
                        detail={bar.detail}
                        detailTitle={bar.detailTitle}
                      />
                    ))}
                    {acc.quota?.sampledAt ? (
                      <div className="oct-ds-hint oct-ds-num">
                        {t('上次采样', 'Last sampled')}: {formatShortTime(acc.quota.sampledAt)}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="oct-ds-stack" style={{ gap: 4 }}>
                    <div className="oct-ds-hint">{t('暂未采样到模型组额度', 'Quota not sampled yet')}</div>
                    {acc.quota?.sampledAt ? (
                      <div className="oct-ds-hint oct-ds-num">
                        {t('上次采样', 'Last sampled')}: {formatShortTime(acc.quota.sampledAt)}
                      </div>
                    ) : null}
                  </div>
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
                        if (res.ok) onAccountsChanged?.();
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
                      if (res.ok) onAccountsChanged?.();
                      else setNotice({ tone: 'danger', text: res.error ?? t('登录启动失败', 'Failed to start login') });
                    }}
                  >
                    {isAgyAccountAuthenticated(acc) ? t('重新登录', 'Re-login') : t('登录', 'Sign in')}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    disabled={busyId !== null || !acc.enabled || Boolean(acc.quotaRefreshUnavailable)}
                    title={acc.quotaRefreshUnavailable || undefined}
                    onClick={async () => {
                      setBusyId(`quota:${acc.id}`);
                      setNotice(null);
                      try {
                        const next = await requestAccountAction('refresh', acc.id);
                        autoQuotaCooldownRef.current.delete(acc.id);
                        if (mountedRef.current) {
                          setNow(Date.now());
                        }
                        onStatusUpdateRef.current(next);
                        onAccountsChangedRef.current?.();
                      } catch (err) {
                        const errStatus = (err as { status?: StatusSnapshot | undefined } | null)?.status;
                        if (errStatus) onStatusUpdateRef.current(errStatus);
                        if (mountedRef.current) {
                          setNotice({
                            tone: 'danger',
                            text: err instanceof Error && err.message ? err.message : t('配额刷新失败，请稍后重试。', 'Failed to refresh quota. Please try again.'),
                          });
                        }
                      } finally {
                        if (mountedRef.current) {
                          setBusyId(null);
                        }
                      }
                    }}
                  >
                    {busyId === `quota:${acc.id}` ? t('刷新配额中…', 'Refreshing quota…') : t('刷新配额', 'Refresh quota')}
                  </ActionButton>
                  <ActionButton
                    size="sm"
                    disabled={busyId !== null || !acc.enabled}
                    onClick={async () => {
                      setBusyId(`refresh:${acc.id}`);
                      setNotice(null);
                      const res = await refreshAccountAuth(acc.id);
                      if (res.status) onStatusUpdateRef.current(res.status);
                      if (res.ok) {
                        if (mountedRef.current) {
                          setNow(Date.now());
                        }
                        onAccountsChangedRef.current?.();
                      } else if (mountedRef.current) {
                        setNotice({
                          tone: 'danger',
                          text: res.error ?? t('刷新认证状态失败，请稍后重试。', 'Failed to refresh account auth status.'),
                        });
                      }
                      if (mountedRef.current) {
                        setBusyId(null);
                      }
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
                      if (res.ok) onAccountsChanged?.();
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
                          if (res.ok) onAccountsChanged?.();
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
