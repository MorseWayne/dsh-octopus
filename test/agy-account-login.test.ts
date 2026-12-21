import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AccountLoginManager } from '../src/adapter/engines/agy/runtime/account-login.ts';
import type { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { registerAcpRoutes, type ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts';
import type { AccountLoginSessionSnapshot, StatusSnapshot } from '../src/core/agy-types.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeAgySnapshot } from './native-ui-helpers.ts';

function makeFakeLoginChild(opts: {
  authUrl: string;
  onCode?: (code: string, child: EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null }) => void;
}): { child: ChildProcess; killedSignals: string[]; receivedCodes: string[] } {
  const emitter = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (signal?: NodeJS.Signals) => boolean;
  };
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.stdin = new PassThrough();
  emitter.exitCode = null;
  emitter.signalCode = null;
  const killedSignals: string[] = [];
  const receivedCodes: string[] = [];

  emitter.kill = (signal?: NodeJS.Signals) => {
    const sig = signal ?? 'SIGTERM';
    killedSignals.push(sig);
    if (emitter.exitCode === null && emitter.signalCode === null) {
      emitter.signalCode = sig;
      queueMicrotask(() => emitter.emit('close', null, sig));
    }
    return true;
  };

  let stdinBuf = '';
  emitter.stdin.on('data', (chunk: Buffer) => {
    stdinBuf += chunk.toString('utf8');
    if (stdinBuf.includes('\n')) {
      const code = stdinBuf.trim();
      receivedCodes.push(code);
      if (opts.onCode) {
        opts.onCode(code, emitter);
      } else {
        emitter.exitCode = 0;
        queueMicrotask(() => emitter.emit('close', 0, null));
      }
    }
  });

  queueMicrotask(() => {
    emitter.stdout.write(`Open this link in a browser to log in with Google:\n\n  ${opts.authUrl}\n\nThen paste the authorization code:\n`);
  });

  return { child: emitter as unknown as ChildProcess, killedSignals, receivedCodes };
}

async function invokeRoute(
  route: ExactRouteSpec,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = body !== undefined ? { 'content-type': 'application/json' } : {};
  let resStatus = 0;
  let resBody = '';
  const res = {
    writeHead(status: number) {
      resStatus = status;
      return this;
    },
    end(chunk?: string) {
      resBody = chunk ?? '';
    },
  } as unknown as ServerResponse;

  const done = route.handler(req, res, { principal: { kind: 'owner' } });
  if (body !== undefined) {
    req.emit('data', Buffer.from(JSON.stringify(body)));
  }
  req.emit('end');
  await done;
  return { status: resStatus, json: resBody ? JSON.parse(resBody) : {} };
}

function mountLoginRoutes(manager: AccountLoginManager): {
  routes: Map<string, ExactRouteSpec>;
  dispose: () => void;
} {
  const routes = new Map<string, ExactRouteSpec>();
  const poolEmitter = new EventEmitter();
  const fakePool = Object.assign(poolEmitter, {
    getStatus: (): StatusSnapshot => makeAgySnapshot({ activeLogin: manager.getPublicSnapshot() }),
  }) as unknown as AcpSessionPool;

  const dispose = registerAcpRoutes(
    {
      register(spec) {
        routes.set(spec.path, spec);
        return () => routes.delete(spec.path);
      },
    },
    fakePool,
    {
      sseThrottleMs: 0,
      getPrivateLogin: id => manager.getPrivateSnapshot(id),
      getActiveLogin: () => manager.getActivePersonalSnapshot(),
      startAccountLogin: async ({ accountId, label }) =>
        await manager.startLogin({
          accountId: accountId ?? 'pending-new',
          accountLabel: label ?? '新 Google 账号',
          isNewAccount: !accountId,
          authMethod: 'oauth-personal',
          bin: 'agy',
          cwd: '/tmp',
        }),
      submitAccountLoginCode: async (loginId, code, version) =>
        await manager.submitCode(loginId, code, version),
      cancelAccountLogin: loginId => manager.cancelLogin(loginId),
    },
  );
  return { routes, dispose };
}

test('AccountLoginManager and login routes expose active personal session, redact SSE status, and support exact + fallback cancel', async t => {
  const authUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=test-client&state=abc123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback';
  const spawned: Array<ReturnType<typeof makeFakeLoginChild>> = [];
  let failNextSubmit = false;

  const manager = new AccountLoginManager({
    spawnFn: () => {
      const fake = makeFakeLoginChild({
        authUrl,
        onCode: (_code, child) => {
          if (failNextSubmit) {
            (child as unknown as { stderr: PassThrough }).stderr.write('error: invalid_grant\n');
            child.exitCode = 1;
            queueMicrotask(() => child.emit('close', 1, null));
          } else {
            child.exitCode = 0;
            queueMicrotask(() => child.emit('close', 0, null));
          }
        },
      });
      spawned.push(fake);
      return fake.child;
    },
  });
  const { routes, dispose } = mountLoginRoutes(manager);
  t.after(() => {
    dispose();
    manager.dispose();
  });

  // 1. Before any login, GET /accounts/login/active returns 200 with login: null.
  const idleActive = await invokeRoute(routes.get('/plugins/agy-acp/accounts/login/active')!, 'GET', '/plugins/agy-acp/accounts/login/active');
  assert.equal(idleActive.status, 200);
  assert.equal(idleActive.json.ok, true);
  assert.equal(idleActive.json.login, null);

  // 2. Starting personal login returns private login with loginId + authUrl, while status.activeLogin stays redacted.
  const started = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/start')!,
    'POST',
    '/plugins/agy-acp/accounts/login/start',
    { authMethod: 'oauth-personal', label: '主力号' },
  );
  assert.equal(started.status, 200);
  assert.equal(started.json.ok, true);
  assert.ok(started.json.login.loginId);
  assert.equal(started.json.login.authUrl, authUrl);
  assert.equal(started.json.login.state, 'awaiting_code');
  assert.equal(started.json.status.activeLogin.loginId, '');
  assert.equal(started.json.status.activeLogin.authUrl, undefined);
  assert.equal(started.json.status.activeLogin.message, 'Google 账号登录');

  // 3. GET /accounts/login/active restores the full private login session for page reloads.
  const restored = await invokeRoute(routes.get('/plugins/agy-acp/accounts/login/active')!, 'GET', '/plugins/agy-acp/accounts/login/active');
  assert.equal(restored.status, 200);
  assert.equal(restored.json.login.loginId, started.json.login.loginId);
  assert.equal(restored.json.login.authUrl, authUrl);

  // 4. Submitting code with wrong ID (e.g., accountId) is rejected; submitting with loginId succeeds and clears active.
  const wrongSubmit = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/code')!,
    'POST',
    '/plugins/agy-acp/accounts/login/code',
    { loginId: 'pending-new', code: '4/0A-valid-code' },
  );
  assert.equal(wrongSubmit.status, 409);

  const okSubmit = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/code')!,
    'POST',
    '/plugins/agy-acp/accounts/login/code',
    { loginId: started.json.login.loginId, code: '4/0A-valid-code' },
  );
  assert.equal(okSubmit.status, 200);
  assert.equal(okSubmit.json.login.state, 'succeeded');
  assert.equal(okSubmit.json.status.activeLogin, null);
  assert.deepEqual(spawned[0]!.receivedCodes, ['4/0A-valid-code']);

  const afterSuccess = await invokeRoute(routes.get('/plugins/agy-acp/accounts/login/active')!, 'GET', '/plugins/agy-acp/accounts/login/active');
  assert.equal(afterSuccess.json.login, null);

  // 5. Failed code exchange retires activeLogin so the UI is never stuck, while state?loginId retains the reason.
  failNextSubmit = true;
  const started2 = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/start')!,
    'POST',
    '/plugins/agy-acp/accounts/login/start',
    { authMethod: 'oauth-personal' },
  );
  const failedSubmit = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/code')!,
    'POST',
    '/plugins/agy-acp/accounts/login/code',
    { loginId: started2.json.login.loginId, code: '4/0A-bad-code' },
  );
  assert.equal(failedSubmit.status, 400);
  assert.match(failedSubmit.json.error, /invalid_grant/);
  assert.equal(failedSubmit.json.status.activeLogin, null);
  const afterFailActive = await invokeRoute(routes.get('/plugins/agy-acp/accounts/login/active')!, 'GET', '/plugins/agy-acp/accounts/login/active');
  assert.equal(afterFailActive.json.login, null);
  const failedState = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/state')!,
    'GET',
    `/plugins/agy-acp/accounts/login/state?loginId=${encodeURIComponent(started2.json.login.loginId)}`,
  );
  assert.equal(failedState.status, 200);
  assert.equal(failedState.json.login.state, 'failed');

  // 6. Cancel with mismatched loginId does not cancel; cancel without loginId cancels the active session safely.
  failNextSubmit = false;
  const started3 = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/start')!,
    'POST',
    '/plugins/agy-acp/accounts/login/start',
    { authMethod: 'oauth-personal' },
  );
  const mismatchCancel = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/cancel')!,
    'POST',
    '/plugins/agy-acp/accounts/login/cancel',
    { loginId: 'other-id' },
  );
  assert.equal(mismatchCancel.status, 200);
  assert.ok(mismatchCancel.json.status.activeLogin, 'mismatched loginId must not cancel an unrelated session');

  const badTypeCancel = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/cancel')!,
    'POST',
    '/plugins/agy-acp/accounts/login/cancel',
    { loginId: 123 },
  );
  assert.equal(badTypeCancel.status, 400);

  const fallbackCancel = await invokeRoute(
    routes.get('/plugins/agy-acp/accounts/login/cancel')!,
    'POST',
    '/plugins/agy-acp/accounts/login/cancel',
    {},
  );
  assert.equal(fallbackCancel.status, 200);
  assert.equal(fallbackCancel.json.status.activeLogin, null);
  assert.ok(spawned[2]!.killedSignals.includes('SIGTERM'));
  assert.equal(manager.getActivePersonalSnapshot(), null);
  assert.equal(manager.getPrivateSnapshot(started3.json.login.loginId)?.state, 'cancelled');
});

test('AgyAccountsTab opens popup on personal OAuth start, renders auth links, submits/cancels with loginId, and does not pre-create empty accounts', async t => {
  const authUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=ui-1';
  const requests: Array<{ url: string; method: string; body?: any }> = [];
  const popupEvents: string[] = [];
  const popupNavigations: string[] = [];
  let popupClosed = 0;
  let popupMode: 'allow' | 'block' | 'fail-shell-fallback-direct' = 'allow';

  let currentStatus = makeAgySnapshot({ accounts: [], activeLogin: null });

  const privateLogin: AccountLoginSessionSnapshot = {
    loginId: 'login-uuid-001',
    accountId: 'pending-1234',
    accountLabel: '主力号',
    isNewAccount: true,
    authMethod: 'oauth-personal',
    stepVersion: 1,
    state: 'awaiting_code',
    authUrl,
    message: '请在浏览器完成 Google 授权，然后将授权码粘贴到下方',
    startedAt: Date.now(),
    expiresAt: Date.now() + 600_000,
  };
  const publicActiveLogin: AccountLoginSessionSnapshot = {
    loginId: '',
    accountId: 'pending-1234',
    accountLabel: '主力号',
    isNewAccount: true,
    authMethod: 'oauth-personal',
    stepVersion: 1,
    state: 'awaiting_code',
    message: 'Google 账号登录',
    startedAt: privateLogin.startedAt,
    expiresAt: privateLogin.expiresAt,
  };

  const h = await loadStatefulUiBundle(
    `export { AgyAccountsTab } from './src/ui/features/agy/AgyAccountsTab.tsx';`,
    {
      window: {
        open: (targetUrl?: string) => {
          if (popupMode === 'block') return null;
          if (popupMode === 'fail-shell-fallback-direct') {
            if (!targetUrl) {
              return {
                closed: false,
                opener: {},
                document: { title: '', body: { textContent: '' } },
                location: {
                  replace: () => { throw new Error('shell nav blocked'); },
                },
                close: () => { popupClosed += 1; },
              };
            }
            popupNavigations.push(`direct:${targetUrl}`);
            return { closed: false };
          }
          let openerVal: unknown = {};
          return {
            closed: false,
            get opener() { return openerVal; },
            set opener(v: unknown) {
              openerVal = v;
              if (v === null) popupEvents.push('opener=null');
            },
            document: { title: '', body: { textContent: '' } },
            location: {
              replace: (url: string) => {
                popupEvents.push(`replace:${url}`);
                popupNavigations.push(url);
              },
            },
            close: () => { popupClosed += 1; },
          };
        },
      },
      fetch: async (url: string, init?: RequestInit) => {
        if (url === '/plugins/agy-acp/env/versions') return Response.json({ ok: false }, { status: 503 });
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        requests.push({ url, method: init?.method ?? 'GET', body });
        if (url === '/plugins/agy-acp/accounts/login/start') {
          currentStatus = { ...currentStatus, activeLogin: publicActiveLogin };
          return Response.json({ ok: true, login: privateLogin, status: currentStatus });
        }
        if (url === '/plugins/agy-acp/accounts/login/code') {
          currentStatus = { ...currentStatus, activeLogin: null };
          return Response.json({
            ok: true,
            login: { ...privateLogin, state: 'succeeded', authUrl: undefined, message: '已成功登录并添加账号「主力号」！' },
            status: currentStatus,
          });
        }
        if (url === '/plugins/agy-acp/accounts/login/cancel') {
          currentStatus = { ...currentStatus, activeLogin: null };
          return Response.json({ ok: true, status: currentStatus });
        }
        return Response.json({ ok: false, error: `unexpected ${url}` }, { status: 500 });
      },
    },
  );
  t.after(h.resetHooks);

  const renderTab = () => h.render(h.exports.AgyAccountsTab, {
    status: currentStatus,
    locale: 'zh',
    onStatusUpdate: (next: StatusSnapshot) => { currentStatus = next; },
  });

  // 1. Open personal add form, enter label, and submit -> starts pending login without /accounts/add.
  const initial = renderTab();
  const addPersonalBtn = initial.controls.find(c => c.tag === 'button' && c.text === '添加个人账号');
  assert.ok(addPersonalBtn);
  addPersonalBtn.props.onClick();

  const withForm = renderTab();
  const labelInput = withForm.controls.find(c => c.tag === 'input');
  assert.ok(labelInput);
  labelInput.props.onChange({ target: { value: '主力号' } });

  const readyForm = renderTab();
  const addForm = readyForm.controls.find(c => c.tag === 'form');
  assert.ok(addForm);
  await addForm.props.onSubmit({ preventDefault: () => {} });

  assert.equal(requests.some(r => r.url.includes('/accounts/add')), false, 'must not pre-create an empty account');
  assert.equal(requests[0]?.url, '/plugins/agy-acp/accounts/login/start');
  assert.deepEqual(requests[0]?.body, { authMethod: 'oauth-personal', label: '主力号' });
  assert.deepEqual(popupNavigations, [authUrl]);
  assert.deepEqual(popupEvents, [`replace:${authUrl}`, 'opener=null'], 'must navigate popup BEFORE disowning opener');
  assert.equal(popupClosed, 0);

  // 2. Login card renders the real authUrl link, readonly URL field, copy button, and full guidance message.
  const awaiting = renderTab();
  assert.ok(awaiting.html.includes('href="https://accounts.google.com/o/oauth2/auth?client_id=test&amp;state=ui-1"'));
  assert.ok(awaiting.html.includes('value="https://accounts.google.com/o/oauth2/auth?client_id=test&amp;state=ui-1"'));
  assert.match(awaiting.html, /打开授权页/);
  assert.match(awaiting.html, /复制链接/);
  assert.match(awaiting.html, /请在浏览器完成 Google 授权/);

  // 3. Submit authorization code -> sends real loginId (not accountId).
  const codeInput = awaiting.controls.find(c => c.tag === 'input' && String(c.props.placeholder).includes('授权码'));
  assert.ok(codeInput);
  codeInput.props.onChange({ target: { value: '4/0A-ui-code' } });

  const withCode = renderTab();
  const codeForm = withCode.controls.find(c => c.tag === 'form');
  assert.ok(codeForm);
  codeForm.props.onSubmit({ preventDefault: () => {} });
  await new Promise(resolve => setTimeout(resolve, 10));

  const submitReq = requests.find(r => r.url === '/plugins/agy-acp/accounts/login/code');
  assert.ok(submitReq);
  assert.deepEqual(submitReq.body, { loginId: 'login-uuid-001', code: '4/0A-ui-code' });

  const afterSubmit = renderTab();
  assert.doesNotMatch(afterSubmit.html, /正在登录账号/);
  assert.match(afterSubmit.html, /已成功登录并添加账号「主力号」/);

  // 4. Popup-blocked fallback still renders links, and cancel sends the real loginId.
  popupMode = 'block';
  const openFormAgain = afterSubmit.controls.find(c => c.tag === 'button' && c.text === '添加个人账号');
  openFormAgain!.props.onClick();
  const blockedForm = renderTab().controls.find(c => c.tag === 'form');
  await blockedForm!.props.onSubmit({ preventDefault: () => {} });

  const blockedView = renderTab();
  assert.match(blockedView.html, /浏览器拦截了自动弹出窗口/);
  assert.match(blockedView.html, /打开授权页/);

  const cancelBtn = blockedView.controls.find(c => c.tag === 'button' && c.text === '取消登录');
  assert.ok(cancelBtn);
  cancelBtn.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 10));

  const cancelReq = requests.find(r => r.url === '/plugins/agy-acp/accounts/login/cancel');
  assert.ok(cancelReq);
  assert.deepEqual(cancelReq.body, { loginId: 'login-uuid-001' });
  assert.doesNotMatch(renderTab().html, /正在登录账号/);

  // 5. If navigating the pre-opened blank shell throws, closes stale shell and falls back to direct window.open(authUrl).
  popupMode = 'fail-shell-fallback-direct';
  const afterCancel = renderTab();
  afterCancel.controls.find(c => c.tag === 'button' && c.text === '添加个人账号')!.props.onClick();
  const fallbackForm = renderTab().controls.find(c => c.tag === 'form');
  await fallbackForm!.props.onSubmit({ preventDefault: () => {} });
  assert.equal(popupClosed, 1);
  assert.ok(popupNavigations.includes(`direct:${authUrl}`));
});

test('AccountLoginManager waits for whitespace terminator and strips OSC escapes before resolving chunked OAuth URLs', async t => {
  const part1 = 'https://accounts.google.com/o/oauth2/auth?client_id=chunked-client';
  const part2 = '&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=chunk-xyz';
  const fullUrl = part1 + part2;

  const manager = new AccountLoginManager({
    spawnFn: () => {
      const emitter = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: PassThrough;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: (signal?: NodeJS.Signals) => boolean;
      };
      emitter.stdout = new PassThrough();
      emitter.stderr = new PassThrough();
      emitter.stdin = new PassThrough();
      emitter.exitCode = null;
      emitter.signalCode = null;
      emitter.kill = (signal?: NodeJS.Signals) => {
        emitter.signalCode = signal ?? 'SIGTERM';
        queueMicrotask(() => emitter.emit('close', null, emitter.signalCode));
        return true;
      };
      queueMicrotask(() => {
        // Chunk 1 ends mid-URL with an OSC 8 hyperlink prefix and NO trailing whitespace yet.
        emitter.stdout.write(`Open:\n  \u001b]8;;${fullUrl}\u0007${part1}`);
        setTimeout(() => {
          // Chunk 2 completes the URL, closes OSC 8, and adds trailing newline.
          emitter.stdout.write(`${part2}\u001b]8;;\u0007\nThen paste:\n`);
        }, 15);
      });
      return emitter as unknown as ChildProcess;
    },
  });
  t.after(() => manager.dispose());

  const snap = await manager.startLogin({
    accountId: 'pending-chunk',
    accountLabel: 'Chunk Test',
    authMethod: 'oauth-personal',
    bin: 'agy',
    cwd: '/tmp',
  });
  assert.equal(snap.authUrl, fullUrl);
});

test('AgyAccountsTab restores active OAuth session after page reload and renders enterprise manualCommand', async t => {
  const authUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=reload&state=r1';
  const manualCmd = 'HOME="/tmp/agy/ent-1" agy acp --login';
  const requests: Array<{ url: string; method: string; body?: any }> = [];

  const activeGate = Promise.withResolvers<Response>();
  let currentStatus = makeAgySnapshot({
    accounts: [
      {
        id: 'ent-1',
        label: 'Corp GCP',
        authMethod: 'oauth-business',
        gcpProjectId: 'my-corp-gcp',
        enabled: true,
        hasSandboxHome: true,
        activeLeases: 0,
        authStatus: 'not_logged_in',
        families: {},
        lastError: null,
        lastUsedAt: null,
      },
    ],
    activeLogin: {
      loginId: '',
      accountId: 'pending-reload',
      accountLabel: '重载账号',
      authMethod: 'oauth-personal',
      stepVersion: 1,
      state: 'awaiting_code',
      message: 'Google 账号登录',
      startedAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    },
  });

  const h = await loadStatefulUiBundle(
    `export { AgyAccountsTab } from './src/ui/features/agy/AgyAccountsTab.tsx';`,
    {
      window: {},
      fetch: async (url: string, init?: RequestInit) => {
        if (url === '/plugins/agy-acp/env/versions') return Response.json({ ok: false }, { status: 503 });
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        requests.push({ url, method: init?.method ?? 'GET', body });
        if (url === '/plugins/agy-acp/accounts/login/active') {
          return activeGate.promise;
        }
        if (url === '/plugins/agy-acp/accounts/manual-login/prepare') {
          return Response.json({ ok: true, accountId: 'ent-1', manualCommand: manualCmd, status: currentStatus });
        }
        return Response.json({ ok: true, status: currentStatus });
      },
    },
  );
  t.after(h.resetHooks);

  const renderTab = () => h.render(h.exports.AgyAccountsTab, {
    status: currentStatus,
    locale: 'zh',
    onStatusUpdate: (next: StatusSnapshot) => { currentStatus = next; },
  });

  // 1. Initial mount with redacted activeLogin automatically fetches GET /accounts/login/active.
  const booting = renderTab();
  assert.match(booting.html, /正在同步当前登录会话的授权链接/);
  assert.equal(requests[0]?.url, '/plugins/agy-acp/accounts/login/active');

  activeGate.resolve(Response.json({
    ok: true,
    login: {
      loginId: 'login-restored-99',
      accountId: 'pending-reload',
      accountLabel: '重载账号',
      authMethod: 'oauth-personal',
      stepVersion: 1,
      state: 'awaiting_code',
      authUrl,
      message: '已恢复登录链接，请在浏览器完成授权',
      startedAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    },
    status: currentStatus,
  }));
  await new Promise(resolve => setTimeout(resolve, 10));

  const restored = renderTab();
  assert.ok(restored.html.includes('href="https://accounts.google.com/o/oauth2/auth?client_id=reload&amp;state=r1"'));
  assert.match(restored.html, /已恢复登录链接/);

  // 2. Clicking Sign in on an existing enterprise account calls manual-login/prepare and renders manualCommand.
  const enterpriseSignInBtn = restored.controls.find(c => c.tag === 'button' && c.text === '登录');
  assert.ok(enterpriseSignInBtn);
  enterpriseSignInBtn.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 10));

  const prepReq = requests.find(r => r.url === '/plugins/agy-acp/accounts/manual-login/prepare');
  assert.ok(prepReq);
  assert.equal(prepReq.body.accountId, 'ent-1');

  const withCmd = renderTab();
  assert.match(withCmd.html, /企业账号终端登录命令/);
  assert.ok(withCmd.html.includes('HOME=&quot;/tmp/agy/ent-1&quot; agy acp --login'));
  assert.match(withCmd.html, /复制命令/);
  assert.match(withCmd.html, /刷新认证状态/);
});

test('AgyAccountsTab allows fallback cancel and retry when GET /accounts/login/active fails', async t => {
  const requests: Array<{ url: string; body?: any }> = [];
  let currentStatus = makeAgySnapshot({
    accounts: [],
    activeLogin: {
      loginId: '',
      accountId: 'pending-stuck',
      accountLabel: '卡住的会话',
      authMethod: 'oauth-personal',
      stepVersion: 1,
      state: 'awaiting_code',
      message: 'Google 账号登录',
      startedAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    },
  });

  const h = await loadStatefulUiBundle(
    `export { AgyAccountsTab } from './src/ui/features/agy/AgyAccountsTab.tsx';`,
    {
      window: {},
      fetch: async (url: string, init?: RequestInit) => {
        if (url === '/plugins/agy-acp/env/versions') return Response.json({ ok: false }, { status: 503 });
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        requests.push({ url, body });
        if (url === '/plugins/agy-acp/accounts/login/active') {
          return Response.json({ error: 'temporary error' }, { status: 500 });
        }
        if (url === '/plugins/agy-acp/accounts/login/cancel') {
          currentStatus = { ...currentStatus, activeLogin: null };
          return Response.json({ ok: true, status: currentStatus });
        }
        return Response.json({ ok: true, status: currentStatus });
      },
    },
  );
  t.after(h.resetHooks);

  const renderTab = () => h.render(h.exports.AgyAccountsTab, {
    status: currentStatus,
    locale: 'zh',
    onStatusUpdate: (next: StatusSnapshot) => { currentStatus = next; },
  });

  renderTab();
  await new Promise(resolve => setTimeout(resolve, 10));

  const failedSync = renderTab();
  assert.match(failedSync.html, /未能获取当前登录会话的授权链接/);
  assert.match(failedSync.html, /重试加载链接/);

  const cancelBtn = failedSync.controls.find(c => c.tag === 'button' && c.text === '取消登录');
  assert.ok(cancelBtn);
  cancelBtn.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 10));

  const cancelReq = requests.find(r => r.url === '/plugins/agy-acp/accounts/login/cancel');
  assert.ok(cancelReq);
  assert.deepEqual(cancelReq.body, {});
  assert.doesNotMatch(renderTab().html, /正在登录账号/);
});
