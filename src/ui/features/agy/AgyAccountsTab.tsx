import * as React from 'react';
import { isAgyAccountAuthenticated } from '../../../core/agy-account-routing.ts';
import type {
  AccountHealthSnapshot,
  AccountLoginSessionSnapshot,
  QuotaBucketState,
  StatusSnapshot,
} from '../../../core/agy-types.ts';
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
  isBusinessAccount,
  lowQuotaWarnings,
  nextAccountExpiry,
  requestAccountAction,
  shouldAutoFetchQuota,
  summarizeAccountLastError,
} from '../../store/agy/account-display.ts';
import {
  cancelAccountLogin,
  copyToClipboard,
  fetchAccountLoginState,
  fetchActiveAccountLogin,
  prepareManualEnterpriseLogin,
  refreshAccountAuth,
  refreshModels,
  removeManagedAccount,
  resetAccountUsage,
  runEnvironmentCheck,
  selectActiveAccount,
  startAgyInstall,
  startPersonalAccountLogin,
  submitAccountLoginCode,
  updateManagedAccount,
} from '../../store/agy/panel-actions.ts';
import { AgyAccountModels } from './AgyAccountModels.tsx';
import { AgyCliVersions } from './AgyCliVersions.tsx';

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
  if (acc.authVerification === 'local_only' || acc.authVerification === 'unverified' || acc.modelCatalog?.failure) return 'warn';
  if (lowQuotaWarnings(acc.quota, now).length > 0) return 'warn';
  return isAgyAccountAuthenticated(acc) ? 'ok' : 'neutral';
}

function accountStateText(acc: AccountHealthSnapshot, zh: boolean): string {
  if (!acc.enabled) return zh ? '已停用' : 'Disabled';
  if (acc.tosBlocked) return zh ? '风控隔离' : 'TOS blocked';
  if (acc.verificationRequired) return zh ? '需验证' : 'Verification required';
  if (acc.authStatus === 'not_logged_in') return zh ? '未登录' : 'Signed out';
  if (acc.authVerification === 'local_only') return zh ? '本地凭据已保存 · 待在线验证' : 'Local credentials · Verification pending';
  if (acc.authVerification === 'verified') return zh ? '已登录 · 已在线验证' : 'Signed in · Verified online';
  if (acc.authVerification === 'unverified') return zh ? '未通过在线验证' : 'Not verified online';
  if (isAgyAccountAuthenticated(acc)) return zh ? '已登录' : 'Signed in';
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

function isActivePersonalLoginState(state: AccountLoginSessionSnapshot['state']): boolean {
  return state === 'starting' || state === 'awaiting_code' || state === 'exchanging' || state === 'verifying';
}

function isGoogleOAuthUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'accounts.google.com';
  } catch {
    return false;
  }
}

function loginStateLabel(state: AccountLoginSessionSnapshot['state'], zh: boolean): string {
  switch (state) {
    case 'starting':
      return zh ? '正在生成授权链接…' : 'Preparing authorization link…';
    case 'awaiting_code':
      return zh ? '等待输入授权码' : 'Awaiting authorization code';
    case 'exchanging':
      return zh ? '正在验证授权码…' : 'Verifying authorization code…';
    case 'verifying':
      return zh ? '正在确认登录状态…' : 'Verifying sign-in…';
    case 'succeeded':
      return zh ? '已完成' : 'Completed';
    case 'failed':
      return zh ? '登录失败' : 'Failed';
    case 'cancelled':
      return zh ? '已取消' : 'Cancelled';
    default:
      return state;
  }
}

function openOAuthPopupShell(zh: boolean): Window | null {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return null;
  try {
    const popup = window.open('', '_blank');
    if (!popup) return null;
    try {
      if (popup.document) {
        popup.document.title = zh ? '正在打开 Google 登录…' : 'Opening Google Sign-In…';
        if (popup.document.body) {
          popup.document.body.textContent = zh
            ? '正在生成 Google 授权链接，请稍候…（若未自动跳转，请返回 DSH 页面点击「打开授权页」或复制链接）'
            : 'Preparing Google authorization link… (If this tab does not redirect, return to DSH and click "Open authorization page".)';
        }
      }
    } catch {
      // ignore restricted popup document
    }
    return popup;
  } catch {
    return null;
  }
}

function navigateOAuthPopup(popup: Window | null, authUrl: string): boolean {
  if (!popup || popup.closed) return false;
  try {
    // Navigate BEFORE disowning opener so strict site-isolation / COOP browsers
    // do not sever the browsing context before location.replace executes.
    if (popup.location && typeof popup.location.replace === 'function') {
      popup.location.replace(authUrl);
    } else if (popup.location) {
      popup.location.href = authUrl;
    } else {
      return false;
    }
    try {
      popup.opener = null;
    } catch {
      // ignore after cross-origin navigation is queued
    }
    return true;
  } catch {
    return false;
  }
}

function openOrNavigateOAuthPopup(popup: Window | null, authUrl: string): boolean {
  if (navigateOAuthPopup(popup, authUrl)) return true;
  closeOAuthPopup(popup);
  if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
  try {
    const direct = window.open(authUrl, '_blank', 'noopener,noreferrer');
    return Boolean(direct);
  } catch {
    return false;
  }
}

function closeOAuthPopup(popup: Window | null): void {
  if (!popup || popup.closed) return;
  try {
    popup.close();
  } catch {
    // ignore
  }
}

interface ManualEnterpriseGuide {
  accountId: string;
  label: string;
  gcpProjectId?: string | undefined;
  command: string;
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
  const [loginSession, setLoginSession] = React.useState<AccountLoginSessionSnapshot | null>(null);
  const [loginSyncFailed, setLoginSyncFailed] = React.useState(false);
  const [authCode, setAuthCode] = React.useState('');
  const [manualEnterprise, setManualEnterprise] = React.useState<ManualEnterpriseGuide | null>(null);
  const [copiedKind, setCopiedKind] = React.useState<'' | 'url' | 'cmd'>('');
  const [confirmRemoveId, setConfirmRemoveId] = React.useState<string | null>(null);
  const [confirmResetUsage, setConfirmResetUsage] = React.useState(false);

  const addPersonalBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const envCheckBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const installBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const mountedRef = React.useRef(true);
  const autoQuotaInFlightRef = React.useRef<Set<string>>(new Set());
  const autoQuotaCooldownRef = React.useRef<Map<string, number>>(new Map());
  const loginOpSeqRef = React.useRef(0);
  const loginBusyRef = React.useRef(false);
  const activeSyncInFlightRef = React.useRef(false);
  const checkedEndedLoginIdRef = React.useRef('');
  const prevPublicActiveRef = React.useRef(false);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const onStatusUpdateRef = React.useRef(onStatusUpdate);
  onStatusUpdateRef.current = onStatusUpdate;
  const onAccountsChangedRef = React.useRef(onAccountsChanged);
  onAccountsChangedRef.current = onAccountsChanged;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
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
  }, [focusHint, Boolean(status)]);

  const accounts = React.useMemo(() => status?.accounts ?? [], [status?.accounts]);
  const publicActiveLogin = status?.activeLogin ?? null;
  const hasPublicPersonalActive = Boolean(
    publicActiveLogin &&
    publicActiveLogin.authMethod !== 'oauth-business' &&
    isActivePersonalLoginState(publicActiveLogin.state),
  );
  const displayLogin = loginSession ?? (hasPublicPersonalActive ? publicActiveLogin : null);
  const validAuthUrl = isGoogleOAuthUrl(displayLogin?.authUrl) ? displayLogin.authUrl : null;
  const envSnap = status?.environment;
  const binFound = Boolean(envSnap?.agyFound || status?.agentVersion || status?.config.agyBin);
  const installing = envSnap?.installTask?.state === 'running';

  const syncActiveLogin = React.useCallback(async () => {
    if (activeSyncInFlightRef.current) return;
    activeSyncInFlightRef.current = true;
    setLoginSyncFailed(false);
    const opSeq = loginOpSeqRef.current;
    try {
      const res = await fetchActiveAccountLogin();
      if (!mountedRef.current || loginOpSeqRef.current !== opSeq) return;
      if (!res.ok) {
        setLoginSyncFailed(true);
        return;
      }
      if (res.login && res.login.authMethod !== 'oauth-business' && isActivePersonalLoginState(res.login.state)) {
        setLoginSession(res.login);
      } else {
        setLoginSession(null);
      }
    } finally {
      activeSyncInFlightRef.current = false;
    }
  }, []);

  const syncActiveLoginRef = React.useRef(syncActiveLogin);
  syncActiveLoginRef.current = syncActiveLogin;

  // Sync active personal OAuth session from the private endpoint on mount / refresh / SSE transitions.
  React.useEffect(() => {
    const wasPublicActive = prevPublicActiveRef.current;
    prevPublicActiveRef.current = hasPublicPersonalActive;
    if (typeof window === 'undefined' || loginBusyRef.current) return;

    if (hasPublicPersonalActive && publicActiveLogin) {
      const needsSync =
        !loginSession ||
        !loginSession.loginId ||
        loginSession.state !== publicActiveLogin.state ||
        loginSession.stepVersion !== publicActiveLogin.stepVersion ||
        loginSession.accountId !== publicActiveLogin.accountId;
      if (!needsSync || activeSyncInFlightRef.current) return;
      void syncActiveLoginRef.current();
      return;
    }

    if (wasPublicActive && !hasPublicPersonalActive && loginSession) {
      const endedId = loginSession.loginId;
      if (!endedId) {
        setLoginSession(null);
        setAuthCode('');
        return;
      }
      if (checkedEndedLoginIdRef.current === endedId) return;
      checkedEndedLoginIdRef.current = endedId;
      const opSeq = loginOpSeqRef.current;
      void fetchAccountLoginState(endedId).then(res => {
        if (!mountedRef.current || loginOpSeqRef.current !== opSeq) return;
        if (res.ok && res.login) {
          if (isActivePersonalLoginState(res.login.state)) {
            setLoginSession(res.login);
            return;
          }
          setLoginSession(null);
          setAuthCode('');
          if (res.login.state === 'succeeded') {
            setNotice({ tone: 'ok', text: res.login.message });
            onAccountsChangedRef.current?.();
          } else if (res.login.state === 'failed') {
            setNotice({ tone: 'danger', text: res.login.message });
          } else if (res.login.state === 'cancelled') {
            setNotice({ tone: 'warn', text: res.login.message });
          }
          return;
        }
        if (res.notFound) {
          setLoginSession(null);
          setAuthCode('');
        }
      });
    }
  }, [
    hasPublicPersonalActive,
    loginSession?.accountId,
    loginSession?.loginId,
    loginSession?.state,
    loginSession?.stepVersion,
    publicActiveLogin?.accountId,
    publicActiveLogin?.state,
    publicActiveLogin?.stepVersion,
  ]);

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

  async function handleCopy(kind: 'url' | 'cmd', value: string) {
    const ok = await copyToClipboard(value);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedKind(kind);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedKind(prev => (prev === kind ? '' : prev));
      }, 2000);
    } else {
      setNotice({
        tone: 'warn',
        text: kind === 'url'
          ? t('未能复制到剪贴板，请直接点击「打开授权页」。', 'Could not copy link; click "Open authorization page" instead.')
          : t('未能复制到剪贴板，请手动选中上方命令复制。', 'Could not copy command; select and copy it manually.'),
      });
    }
  }

  async function launchPersonalLogin(opts: {
    accountId?: string | undefined;
    label?: string | undefined;
    busyKey: string;
  }) {
    const opSeq = ++loginOpSeqRef.current;
    checkedEndedLoginIdRef.current = '';
    loginBusyRef.current = true;
    setBusyId(opts.busyKey);
    setNotice(null);
    setAuthCode('');

    const popup = openOAuthPopupShell(zh);
    try {
      const started = await startPersonalAccountLogin({
        accountId: opts.accountId,
        label: opts.label,
      });
      if (!mountedRef.current || loginOpSeqRef.current !== opSeq) {
        closeOAuthPopup(popup);
        return;
      }
      if (started.status) onStatusUpdateRef.current(started.status);
      if (!started.ok || !started.login) {
        closeOAuthPopup(popup);
        setNotice({
          tone: 'danger',
          text: started.error ?? t('启动 Google OAuth 登录失败，请重试', 'Failed to start Google OAuth sign-in'),
        });
        return;
      }

      setLoginSession(started.login);
      setAddingKind(null);
      setNewLabel('');
      onAccountsChangedRef.current?.();

      const authUrl = isGoogleOAuthUrl(started.login.authUrl) ? started.login.authUrl : null;
      if (authUrl) {
        const navigated = openOrNavigateOAuthPopup(popup, authUrl);
        setNotice(
          navigated
            ? {
                tone: 'ok',
                text: t(
                  '已在新标签页打开 Google 授权页，完成授权后将授权码或回调链接粘贴到下方即可（若当前浏览器无法访问 Google，可复制链接到可访问 Google 的浏览器完成授权）。',
                  'Opened Google authorization in a new tab. Paste the authorization code or callback URL below once done (or copy the link to any browser with Google access).',
                ),
              }
            : {
                tone: 'warn',
                text: t(
                  '浏览器拦截了自动弹出窗口，请点击下方「打开授权页」或复制授权链接到浏览器完成授权。',
                  'Popup was blocked by the browser. Use "Open authorization page" or copy the authorization link below.',
                ),
              },
        );
      } else {
        closeOAuthPopup(popup);
        setNotice({
          tone: 'warn',
          text: t(
            '登录会话已启动但未收到有效的 Google 授权链接，请取消后重试。',
            'Login started without a valid Google authorization URL. Cancel and try again.',
          ),
        });
      }
    } catch {
      closeOAuthPopup(popup);
      if (mountedRef.current && loginOpSeqRef.current === opSeq) {
        setNotice({ tone: 'danger', text: t('启动 Google 登录失败，请重试', 'Failed to start Google sign-in') });
      }
    } finally {
      if (loginOpSeqRef.current === opSeq) {
        loginBusyRef.current = false;
        if (mountedRef.current) setBusyId(null);
      }
    }
  }

  async function handleAddPersonal(e: React.FormEvent) {
    e.preventDefault();
    const label = newLabel.trim() || undefined;
    await launchPersonalLogin({ label, busyKey: 'add' });
  }

  async function handlePrepareEnterpriseFor(input: {
    accountId?: string | undefined;
    label?: string | undefined;
    gcpProjectId?: string | undefined;
    busyKey: string;
    clearForm?: boolean;
  }) {
    setBusyId(input.busyKey);
    setNotice(null);
    const res = await prepareManualEnterpriseLogin({
      accountId: input.accountId,
      label: input.label,
      gcpProjectId: input.gcpProjectId,
      gcpLocation: input.accountId ? undefined : 'global',
    });
    if (!mountedRef.current) return;
    setBusyId(null);
    if (res.status) onStatusUpdateRef.current(res.status);
    if (!res.ok) {
      setNotice({ tone: 'danger', text: res.error ?? t('准备企业登录失败', 'Failed to prepare enterprise login') });
      return;
    }
    onAccountsChangedRef.current?.();
    const targetId = res.accountId ?? input.accountId ?? '';
    const matched = (res.status?.accounts ?? accounts).find(a => a.id === targetId);
    if (res.manualCommand) {
      setManualEnterprise({
        accountId: targetId,
        label: matched?.label || input.label || targetId || t('企业账号', 'Enterprise Account'),
        gcpProjectId: matched?.gcpProjectId || input.gcpProjectId,
        command: res.manualCommand,
      });
    }
    setNotice({
      tone: 'ok',
      text: t(
        '已生成企业账号终端登录命令，请在宿主机终端完成认证后点击「刷新认证状态」。',
        'Generated enterprise terminal sign-in command. Run it on the host terminal, then click "Refresh auth status".',
      ),
    });
    if (input.clearForm) {
      setAddingKind(null);
      setNewLabel('');
      setEnterpriseProject('');
    }
  }

  async function handlePrepareEnterprise(e: React.FormEvent) {
    e.preventDefault();
    await handlePrepareEnterpriseFor({
      label: newLabel.trim() || t('企业账号', 'Enterprise Account'),
      gcpProjectId: enterpriseProject.trim(),
      busyKey: 'add-ent',
      clearForm: true,
    });
  }

  async function handleSubmitCode() {
    const trimmed = authCode.trim();
    if (!trimmed) return;
    const opSeq = ++loginOpSeqRef.current;
    loginBusyRef.current = true;
    setBusyId('login:submit');
    setNotice(null);
    try {
      let loginId = loginSession?.loginId?.trim() || '';
      if (!loginId) {
        const activeRes = await fetchActiveAccountLogin();
        if (!mountedRef.current || loginOpSeqRef.current !== opSeq) return;
        if (activeRes.ok && activeRes.login?.loginId) {
          loginId = activeRes.login.loginId;
          setLoginSession(activeRes.login);
        }
      }
      if (!loginId) {
        setLoginSession(null);
        setNotice({
          tone: 'danger',
          text: t('当前登录会话不存在或已过期，请重新点击「登录」获取新链接。', 'Sign-in session expired. Click Sign in to start a new one.'),
        });
        return;
      }

      const res = await submitAccountLoginCode(loginId, trimmed);
      if (!mountedRef.current || loginOpSeqRef.current !== opSeq) return;
      if (res.status) onStatusUpdateRef.current(res.status);
      if (res.ok) {
        setAuthCode('');
        setLoginSession(null);
        onAccountsChangedRef.current?.();
        setNotice({
          tone: 'ok',
          text: res.login?.message || t('账号登录成功！', 'Account signed in successfully.'),
        });
      } else {
        setLoginSession(null);
        setNotice({
          tone: 'danger',
          text: res.error ?? t('授权码提交失败，请重新发起登录', 'Failed to verify authorization code. Please sign in again.'),
        });
      }
    } finally {
      if (loginOpSeqRef.current === opSeq) {
        loginBusyRef.current = false;
        if (mountedRef.current) setBusyId(null);
      }
    }
  }

  async function handleCancelLogin() {
    const opSeq = ++loginOpSeqRef.current;
    loginBusyRef.current = true;
    setBusyId('cancel-login');
    setNotice(null);
    try {
      const targetLoginId = loginSession?.loginId?.trim() || undefined;
      const res = await cancelAccountLogin(targetLoginId);
      if (!mountedRef.current || loginOpSeqRef.current !== opSeq) return;
      if (res.status) onStatusUpdateRef.current(res.status);
      if (res.ok) {
        setLoginSession(null);
        setAuthCode('');
        onAccountsChangedRef.current?.();
        setNotice({ tone: 'neutral', text: t('已取消登录', 'Sign-in cancelled') });
      } else {
        setNotice({ tone: 'danger', text: res.error ?? t('取消登录失败，请重试', 'Failed to cancel sign-in') });
      }
    } finally {
      if (loginOpSeqRef.current === opSeq) {
        loginBusyRef.current = false;
        if (mountedRef.current) setBusyId(null);
      }
    }
  }

  async function handleCheckModels(accountId: string) {
    setBusyId(`models:${accountId}`);
    setNotice(null);
    const res = await refreshModels(accountId);
    if (!mountedRef.current) return false;
    setBusyId(null);
    if (res.status) onStatusUpdateRef.current(res.status);
    return res.ok;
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
      {status ? (
        <AgyCliVersions status={status} locale={locale}>
          <ActionButton ref={envCheckBtnRef} size="sm" disabled={busyId !== null} onClick={handleEnvCheck}>
            {t('环境自检', 'Check environment')}
          </ActionButton>
        </AgyCliVersions>
      ) : null}

      {status && (!binFound || status.lastError) ? (
        <NoticeBanner
          tone={binFound ? 'warn' : 'danger'}
          action={
            !binFound ? (
              <ActionButton
                ref={installBtnRef}
                size="sm"
                tone="primary"
                disabled={busyId !== null || installing}
                onClick={handleInstall}
              >
                {installing ? t('安装中…', 'Installing…') : t('一键安装 AGY', 'Install AGY')}
              </ActionButton>
            ) : null
          }
        >
          <div>
            <strong>{binFound ? t('AGY 运行状态提示', 'AGY runtime notice') : t('未检测到 agy 可执行文件', 'agy executable not detected')}</strong>
            {status.lastError ? (
              <div className="oct-ds-hint">
                {t('请运行环境自检，或在下方检测对应账号的模型。', 'Check the environment or check models for the affected account below.')}
              </div>
            ) : null}
          </div>
        </NoticeBanner>
      ) : null}

      {notice ? <NoticeBanner tone={notice.tone}>{notice.text}</NoticeBanner> : null}

      {displayLogin ? (
        <Surface>
          <SectionHeader
            title={t('正在登录账号', 'Account sign-in in progress')}
            description={`${displayLogin.accountLabel || displayLogin.accountId} · ${loginStateLabel(displayLogin.state, zh)}`}
            actions={
              <ActionButton
                size="sm"
                tone="danger"
                disabled={busyId === 'cancel-login' || busyId === 'login:submit'}
                onClick={() => void handleCancelLogin()}
              >
                {busyId === 'cancel-login' ? t('正在取消…', 'Cancelling…') : t('取消登录', 'Cancel')}
              </ActionButton>
            }
          />
          {validAuthUrl ? (
            <div className="oct-ds-stack" style={{ gap: 6 }}>
              <div className="oct-ds-inline">
                <a
                  href={validAuthUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="oct-ds-btn"
                  data-tone="primary"
                  data-size="sm"
                  style={{ textDecoration: 'none' }}
                >
                  {t('打开授权页', 'Open authorization page')}
                </a>
                <ActionButton size="sm" onClick={() => void handleCopy('url', validAuthUrl)}>
                  {copiedKind === 'url' ? t('已复制链接', 'Link copied') : t('复制链接', 'Copy URL')}
                </ActionButton>
              </div>
              <input
                type="text"
                readOnly
                aria-label={t('Google 授权链接', 'Google authorization URL')}
                className="oct-ds-input oct-ds-mono"
                style={{ fontSize: 'var(--oct-text-sm)' }}
                value={validAuthUrl}
                onFocus={e => e.currentTarget.select?.()}
              />
            </div>
          ) : !loginSession ? (
            <div className="oct-ds-inline">
              <span className="oct-ds-hint">
                {loginSyncFailed
                  ? t('未能获取当前登录会话的授权链接，请重试或取消重新登录。', 'Could not restore the active authorization link. Retry or cancel to restart.')
                  : t('正在同步当前登录会话的授权链接…', 'Restoring active sign-in session…')}
              </span>
              {loginSyncFailed ? (
                <ActionButton size="sm" disabled={busyId !== null} onClick={() => void syncActiveLogin()}>
                  {t('重试加载链接', 'Retry')}
                </ActionButton>
              ) : null}
            </div>
          ) : null}
          {displayLogin.state === 'awaiting_code' ? (
            <form
              className="oct-ds-row"
              onSubmit={e => {
                e.preventDefault();
                void handleSubmitCode();
              }}
            >
              <input
                className="oct-ds-input oct-ds-mono"
                style={{ flex: '1 1 240px' }}
                placeholder={t('粘贴回调链接或授权码…', 'Paste callback URL or authorization code…')}
                value={authCode}
                disabled={busyId !== null}
                onChange={e => setAuthCode(e.target.value)}
              />
              <ActionButton
                type="submit"
                tone="primary"
                size="sm"
                disabled={!authCode.trim() || busyId !== null}
              >
                {busyId === 'login:submit' ? t('验证中…', 'Verifying…') : t('提交授权', 'Submit')}
              </ActionButton>
            </form>
          ) : null}
          {displayLogin.message ? (
            <div className="oct-ds-hint" style={{ color: displayLogin.state === 'failed' ? 'var(--oct-danger)' : undefined }}>
              {displayLogin.message}
            </div>
          ) : null}
        </Surface>
      ) : null}

      {manualEnterprise ? (
        <Surface>
          <SectionHeader
            title={t('企业账号终端登录命令', 'Enterprise terminal sign-in command')}
            description={
              manualEnterprise.gcpProjectId
                ? `${manualEnterprise.label} · ${manualEnterprise.gcpProjectId}`
                : manualEnterprise.label
            }
            actions={
              <div className="oct-ds-inline">
                <ActionButton size="sm" onClick={() => void handleCopy('cmd', manualEnterprise.command)}>
                  {copiedKind === 'cmd' ? t('已复制命令', 'Command copied') : t('复制命令', 'Copy command')}
                </ActionButton>
                {manualEnterprise.accountId ? (
                  <ActionButton
                    size="sm"
                    tone="primary"
                    disabled={busyId !== null}
                    onClick={async () => {
                      setBusyId(`manual-refresh:${manualEnterprise.accountId}`);
                      setNotice(null);
                      const res = await refreshAccountAuth(manualEnterprise.accountId);
                      if (!mountedRef.current) return;
                      setBusyId(null);
                      if (res.status) onStatusUpdateRef.current(res.status);
                      if (res.ok) {
                        setNow(Date.now());
                        onAccountsChangedRef.current?.();
                        const updated = res.status?.accounts.find(a => a.id === manualEnterprise.accountId);
                        if (updated?.authVerification === 'verified' && isAgyAccountAuthenticated(updated)) {
                          setManualEnterprise(null);
                          setNotice({
                            tone: 'ok',
                            text: t(
                              `企业账号「${updated.label}」认证已就绪。`,
                              `Enterprise account "${updated.label}" is now verified.`,
                            ),
                          });
                        } else {
                          setNotice({
                            tone: 'warn',
                            text: t(
                              '已刷新状态，但尚未通过在线认证，请确认终端登录完成后再试。',
                              'Status refreshed, but online verification has not succeeded yet. Finish terminal sign-in and retry.',
                            ),
                          });
                        }
                      } else {
                        setNotice({
                          tone: 'danger',
                          text: t('企业认证未通过，请检查终端登录和网络后再刷新认证状态。', 'Enterprise verification failed. Check terminal sign-in and your network, then refresh auth status.'),
                        });
                      }
                    }}
                  >
                    {busyId === `manual-refresh:${manualEnterprise.accountId}`
                      ? t('刷新中…', 'Refreshing…')
                      : t('刷新认证状态', 'Refresh auth status')}
                  </ActionButton>
                ) : null}
                <ActionButton size="sm" onClick={() => setManualEnterprise(null)}>
                  {t('关闭', 'Dismiss')}
                </ActionButton>
              </div>
            }
          />
          <pre
            className="oct-ds-mono"
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: 'var(--oct-radius-sm)',
              border: '1px solid var(--oct-border)',
              background: 'var(--oct-surface-raised)',
              fontSize: 'var(--oct-text-sm)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              userSelect: 'all',
            }}
          >
            {manualEnterprise.command}
          </pre>
          <div className="oct-ds-hint">
            {t(
              '在宿主机终端运行上方命令完成 Google Cloud 企业账号认证，完成后点击「刷新认证状态」校验凭据。',
              'Run the command above in a host terminal to complete enterprise authentication, then click "Refresh auth status".',
            )}
          </div>
        </Surface>
      ) : null}

      <SectionHeader
        title={t('AGY 托管账号与额度', 'Managed AGY Accounts & Quotas')}
        description={t(
          '仅检测所选账号的模型，不切换首选账号，不发起推理。',
          'Check models for one account without changing your preferred account or running inference.',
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
          </div>
        }
      />

      {addingKind === 'personal' ? (
        <Surface>
          <form className="oct-ds-stack" onSubmit={handleAddPersonal}>
            <Field
              label={t('账号备注名（可选）', 'Account label (optional)')}
              hint={t('留空时将在登录成功后自动使用 Google 邮箱命名，取消或失败不会残留未登录账号。', 'Leave blank to use your Google email automatically. Cancelling leaves no empty account behind.')}
            >
              <input
                className="oct-ds-input"
                value={newLabel}
                onChange={e => setNewLabel(e.target.value)}
                placeholder={t('例如：主力 Google 账号', 'e.g. Primary Google account')}
              />
            </Field>
            <div className="oct-ds-inline">
              <ActionButton type="submit" tone="primary" size="sm" disabled={busyId !== null}>
                {busyId === 'add' ? t('正在发起登录…', 'Starting sign-in…') : t('发起 Google OAuth 登录', 'Sign in with Google')}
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
            const enterprise = isBusinessAccount(acc);
            const errSummary = acc.modelCatalog?.failure ? null : summarizeAccountLastError(acc, locale);
            return (
              <Surface key={acc.id}>
                <div className="oct-ds-row">
                  <div className="oct-ds-inline" style={{ overflowWrap: 'anywhere' }}>
                    <StatusDot tone={tone} />
                    <strong>{acc.label}</strong>
                    {enterprise ? <span className="oct-ds-hint">{t('企业', 'Enterprise')}</span> : null}
                    {acc.isPreferred ? <span className="oct-ds-hint">· {t('首选', 'Preferred')}</span> : null}
                  </div>
                  <span className="oct-ds-hint">{accountStateText(acc, zh)}</span>
                </div>

                {acc.email && acc.email !== acc.label ? <div className="oct-ds-hint oct-ds-mono" style={{ overflowWrap: 'anywhere' }}>{acc.email}</div> : null}

                <AgyAccountModels
                  account={acc}
                  locale={locale}
                  checking={busyId === `models:${acc.id}`}
                  disabled={busyId !== null || !acc.enabled || !status?.enabled}
                  onCheck={() => handleCheckModels(acc.id)}
                />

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
                ) : enterprise ? (
                  <div className="oct-ds-hint">{t('企业账号不支持查询额度', 'Quota lookup is unavailable for enterprise accounts.')}</div>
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
                    onClick={() => {
                      if (acc.authMethod === 'oauth-business') {
                        void handlePrepareEnterpriseFor({
                          accountId: acc.id,
                          label: acc.label,
                          gcpProjectId: acc.gcpProjectId,
                          busyKey: `relogin:${acc.id}`,
                        });
                      } else {
                        void launchPersonalLogin({ accountId: acc.id, busyKey: `relogin:${acc.id}` });
                      }
                    }}
                  >
                    {isAgyAccountAuthenticated(acc) ? t('重新登录', 'Re-login') : t('登录', 'Sign in')}
                  </ActionButton>
                  {!enterprise ? (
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
                  ) : null}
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
                          text: t('认证刷新失败，请检查登录状态并检测模型。', 'Could not verify sign-in. Check your login and retry model discovery.'),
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
                          if (res.ok) {
                            setManualEnterprise(prev => (prev?.accountId === acc.id ? null : prev));
                            onAccountsChanged?.();
                          }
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
