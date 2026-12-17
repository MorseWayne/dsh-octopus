import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent as HttpAgent } from 'node:http';
import { BUILTIN_AGENT_MANIFESTS, createDefaultLocalAgentsConfig, inheritHostConfigFor, localDiscoveryKey, parseLocalAgentsConfig, sessionStorageFor } from '../src/core/local-agents.ts';
import { deriveExecutorDiagnostics } from '../src/core/executor-diagnostics.ts';
import { isolatedHome } from '../src/adapter/sandbox/isolated-home.ts';
import { agentHomeLayout, resolveActiveIsolatedAgent, siblingIsolatedAgentRoots } from '../src/adapter/sandbox/agent-homes.ts';
import { codexAccountMasks } from '../src/adapter/sandbox/bwrap-masks.ts';
import { buildIsolatedAgentEnv } from '../src/adapter/agents/cli.ts';
import { mapOpenCodeError } from '../src/adapter/engines/opencode/dialect.ts';
import { connectCodex } from '../src/adapter/dsh/local-agent-codex-rpc.ts';
import { parseCodexOAuthUrl } from '../src/core/local-agent-accounts.ts';
import { prepareOpenCodeConfigHome, sanitizeOpenCodeHostConfig } from '../src/adapter/engines/opencode/host-config.ts';
import { sanitizeCodexConfigToml, syncCodexHostConfig } from '../src/adapter/dsh/codex-host-config.ts';
import { sanitizeAgySettings, syncAgyHostConfig } from '../src/adapter/engines/agy/runtime/host-config.ts';
import { CodexAccounts } from '../src/adapter/dsh/codex-accounts.ts';
import { codexAccountRoute } from '../src/adapter/dsh/codex-account-route.ts';
import { openCodeProviderRoute } from '../src/adapter/dsh/opencode-account-route.ts';
import type { ManagedService } from '../src/adapter/engines/opencode/managed-service.ts';

const signal = new AbortController().signal;

test('defaults use isolated storage and per-agent host config inheritance switches', () => {
  const cfg = createDefaultLocalAgentsConfig();
  assert.equal(sessionStorageFor(cfg, 'codex'), 'isolated');
  assert.equal(sessionStorageFor(cfg, 'opencode'), 'isolated');
  assert.equal(sessionStorageFor(cfg, 'codex', 'cx-123'), 'shared');
  assert.equal(inheritHostConfigFor(cfg, 'codex'), true);
  assert.equal(inheritHostConfigFor(cfg, 'agy'), true);
  assert.equal(inheritHostConfigFor(cfg, 'opencode'), true);

  const parsed = parseLocalAgentsConfig({
    ...cfg,
    codexInheritHostConfig: false,
    agyInheritHostConfig: true,
    opencodeInheritHostConfig: false,
  });
  assert.equal(inheritHostConfigFor(parsed, 'codex'), false);
  assert.equal(inheritHostConfigFor(parsed, 'agy'), true);
  assert.equal(inheritHostConfigFor(parsed, 'opencode'), false);
  assert.notEqual(localDiscoveryKey(parsed), localDiscoveryKey(cfg));
  assert.throws(() => parseLocalAgentsConfig({ ...cfg, codexInheritHostConfig: 'yes' }));
});

test('isolatedHome tolerates symlinked stateDir ancestors and fixes directory mode', t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-iso-sym-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const realState = join(base, 'real-state');
  const linkedState = join(base, 'linked-state');
  mkdirSync(realState, { mode: 0o755 });
  symlinkSync(realState, linkedState);

  const codexDir = isolatedHome(linkedState, 'codex');
  assert.ok(codexDir.endsWith('/real-state/isolated-homes/codex'));
  assert.ok(existsSync(codexDir));

  const ocDir = isolatedHome(linkedState, 'opencode');
  assert.ok(ocDir.endsWith('/real-state/isolated-homes/opencode/data/opencode'));
  assert.ok(existsSync(ocDir));
});

test('OpenCode host config inheritance strips literal apiKey while keeping env refs and skills', t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-oc-cfg-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const hostCfg = join(base, 'host-config');
  const stateDir = join(base, 'state');
  mkdirSync(join(hostCfg, 'opencode', 'skills'), { recursive: true });
  writeFileSync(join(hostCfg, 'opencode', 'opencode.jsonc'), `{
    // comment preserved cleanly
    "model": "openai/gpt-5",
    "providers": {
      "custom": { "options": { "baseURL": "https://api.example.com/v1", "apiKey": "sk-literal-secret" } },
      "envref": { "options": { "apiKey": "{env:MY_API_KEY}" } }
    }
  }`);
  writeFileSync(join(hostCfg, 'opencode', 'skills', 'review.md'), '# review skill');
  writeFileSync(join(hostCfg, 'opencode', 'auth.json'), '{"token":"never-copy"}');

  const sanitized = sanitizeOpenCodeHostConfig({
    providers: {
      a: { apiKey: 'sk-123', options: { apiKey: 'sk-456', baseURL: 'https://x' } },
      b: { options: { apiKey: '{env:OK_KEY}' } },
    },
  });
  const providers = sanitized.providers as Record<string, Record<string, unknown>>;
  assert.equal('apiKey' in providers.a!, false);
  assert.equal('apiKey' in (providers.a!.options as Record<string, unknown>), false);
  assert.equal((providers.b!.options as Record<string, unknown>).apiKey, '{env:OK_KEY}');

  assert.equal(prepareOpenCodeConfigHome({ stateDir, nativeStorage: 'isolated', inheritHostConfig: false, hostConfigHome: hostCfg }), undefined);

  const out = prepareOpenCodeConfigHome({ stateDir, nativeStorage: 'isolated', inheritHostConfig: true, hostConfigHome: hostCfg });
  assert.ok(out);
  const syncedJson = JSON.parse(readFileSync(join(out, 'opencode', 'opencode.json'), 'utf8'));
  assert.equal(syncedJson.model, 'openai/gpt-5');
  assert.equal(syncedJson.providers.custom.options.baseURL, 'https://api.example.com/v1');
  assert.equal('apiKey' in syncedJson.providers.custom.options, false);
  assert.equal(syncedJson.providers.envref.options.apiKey, '{env:MY_API_KEY}');
  assert.equal(readFileSync(join(out, 'opencode', 'skills', 'review.md'), 'utf8'), '# review skill');
  assert.equal(existsSync(join(out, 'opencode', 'auth.json')), false);
});

test('Codex host config inheritance syncs non-credential config and skills without touching auth.json', t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-cx-cfg-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const host = join(base, 'host-codex');
  const target = join(base, 'isolated-codex');
  mkdirSync(join(host, 'skills', 'demo'), { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(host, 'auth.json'), '{"OPENAI_API_KEY":"host-secret"}');
  writeFileSync(join(host, 'AGENTS.md'), 'always respond in Chinese');
  writeFileSync(join(host, 'skills', 'demo', 'SKILL.md'), '# demo');
  writeFileSync(join(host, 'config.toml'), [
    'model = "gpt-5.3-codex"',
    'cli_auth_credentials_store = "keyring"',
    'openai_api_key = "sk-should-strip"',
    '[model_providers.custom]',
    'env_key = "CUSTOM_KEY"',
  ].join('\n'));

  const clean = sanitizeCodexConfigToml(readFileSync(join(host, 'config.toml'), 'utf8'));
  assert.ok(clean.includes('cli_auth_credentials_store = "file"'));
  assert.ok(clean.includes('model = "gpt-5.3-codex"'));
  assert.ok(clean.includes('env_key = "CUSTOM_KEY"'));
  assert.ok(!clean.includes('sk-should-strip'));
  assert.ok(!clean.includes('keyring'));

  syncCodexHostConfig(target, true, host);
  assert.equal(existsSync(join(target, 'auth.json')), false);
  assert.equal(readFileSync(join(target, 'AGENTS.md'), 'utf8'), 'always respond in Chinese');
  assert.equal(readFileSync(join(target, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# demo');
  assert.ok(readFileSync(join(target, 'config.toml'), 'utf8').includes('model = "gpt-5.3-codex"'));

  // Disabling inheritance removes Octopus-managed copies while preserving isolated auth.json.
  writeFileSync(join(target, 'auth.json'), '{"OPENAI_API_KEY":"isolated-key"}');
  syncCodexHostConfig(target, false, host);
  assert.equal(existsSync(join(target, 'AGENTS.md')), false);
  assert.equal(existsSync(join(target, 'config.toml')), false);
  assert.equal(existsSync(join(target, 'auth.json')), true);
});

test('AGY host config inheritance copies non-secret customizations and excludes credentials', t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-agy-cfg-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const hostHome = join(base, 'host');
  const acctHome = join(base, 'account');
  mkdirSync(join(hostHome, '.gemini', 'skills', 's1'), { recursive: true });
  mkdirSync(acctHome, { recursive: true });
  writeFileSync(join(hostHome, '.gemini', 'GEMINI.md'), '# host rules');
  writeFileSync(join(hostHome, '.gemini', 'skills', 's1', 'SKILL.md'), '# s1');
  writeFileSync(join(hostHome, '.gemini', 'oauth_creds.json'), '{"access_token":"secret"}');
  writeFileSync(join(hostHome, '.gemini', 'settings.json'), JSON.stringify({
    theme: 'dark',
    auth: { token: 'secret' },
    nested: { apiKey: 'sk-x', keep: true },
  }));

  const cleaned = sanitizeAgySettings({ theme: 'dark', auth: { token: 'x' }, nested: { apiKey: 'k', keep: 1 } });
  assert.deepEqual(cleaned, { theme: 'dark', nested: { keep: 1 } });

  syncAgyHostConfig(acctHome, true, hostHome);
  assert.equal(readFileSync(join(acctHome, '.gemini', 'GEMINI.md'), 'utf8'), '# host rules');
  assert.equal(readFileSync(join(acctHome, '.gemini', 'skills', 's1', 'SKILL.md'), 'utf8'), '# s1');
  assert.equal(existsSync(join(acctHome, '.gemini', 'oauth_creds.json')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(acctHome, '.gemini', 'settings.json'), 'utf8')), {
    theme: 'dark',
    nested: { keep: true },
  });

  syncAgyHostConfig(acctHome, false, hostHome);
  assert.equal(existsSync(join(acctHome, '.gemini', 'GEMINI.md')), false);
});

test('Codex isolated auth route supports status, API key storage, and logout without leaking keys', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oct-cx-auth-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  let changed = 0;
  const manager = new CodexAccounts(base, () => undefined, () => { changed++; });
  t.after(() => manager.dispose());
  const route = codexAccountRoute(manager);
  const origin = 'https://host.test';
  const post = (body: object) => route.fetch(new Request(origin + route.path, {
    method: 'POST',
    headers: { origin, host: 'host.test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  const initial = await (await post({ action: 'isolatedStatus' })).json();
  assert.equal(initial.signedIn, false);
  assert.ok(initial.home.endsWith('/isolated-homes/codex'));

  const savedRes = await post({ action: 'isolatedApiKey', apiKey: 'sk-test-isolated-123' });
  assert.equal(savedRes.status, 200);
  const saved = await savedRes.json();
  assert.equal(saved.signedIn, true);
  assert.equal(saved.authMode, 'apiKey');
  assert.ok(!JSON.stringify(saved).includes('sk-test-isolated-123'));
  assert.equal(changed, 1);

  const out = await (await post({ action: 'isolatedLogout' })).json();
  assert.equal(out.signedIn, false);
  assert.equal(changed, 2);
});

test('OpenCode provider route proxies v2 REST auth endpoints and strips credential secrets', async t => {
  const state = {
    keys: [] as Array<{ integrationID: string; key: string; label?: string }>,
    activated: [] as string[],
    removed: [] as string[],
    oauthCompleted: false,
    oauthCancelled: false,
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const url = req.url ?? '';
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && url === '/api/integration') {
      res.end(JSON.stringify({
        location: { directory: '/tmp' },
        data: [
          {
            id: 'openai',
            name: 'OpenAI',
            methods: [
              { type: 'key', label: 'API Key' },
              { id: 'oauth-openai', type: 'oauth', label: 'ChatGPT OAuth' },
            ],
            connections: [],
          },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && url === '/api/integration/openai/connect/key') {
      state.keys.push({ integrationID: 'openai', key: body.key, label: body.label });
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === 'POST' && url === '/api/integration/openai/connect/oauth') {
      res.end(JSON.stringify({
        location: { directory: '/tmp' },
        data: {
          attemptID: 'att_123',
          url: 'https://auth.example.com/authorize',
          instructions: 'Sign in in browser',
          mode: 'code',
          time: { created: 1, expires: Date.now() + 60_000 },
        },
      }));
      return;
    }
    if (req.method === 'GET' && url === '/api/integration/openai/connect/oauth/att_123') {
      res.end(JSON.stringify({
        location: { directory: '/tmp' },
        data: { status: state.oauthCompleted ? 'complete' : 'pending', time: { created: 1, expires: Date.now() + 60_000 } },
      }));
      return;
    }
    if (req.method === 'POST' && url === '/api/integration/openai/connect/oauth/att_123/complete') {
      state.oauthCompleted = body.code === 'code-xyz';
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === 'DELETE' && url === '/api/integration/openai/connect/oauth/att_123') {
      state.oauthCancelled = true;
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === 'GET' && url === '/api/credential') {
      res.end(JSON.stringify({
        data: [
          {
            id: 'cred_1',
            integrationID: 'openai',
            label: 'Work',
            active: true,
            value: { type: 'key', key: 'sk-super-secret-must-not-leak' },
          },
        ],
      }));
      return;
    }
    if (req.method === 'POST' && url === '/api/credential/cred_1/activate') {
      state.activated.push('cred_1');
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === 'DELETE' && url === '/api/credential/cred_1') {
      state.removed.push('cred_1');
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const agent = new HttpAgent();
  t.after(() => {
    agent.destroy();
    server.close();
  });

  const managed: ManagedService = {
    async use(_caller, run) {
      return run({
        cwd: '/tmp',
        instance: 'inst',
        version: '2.5.1',
        pid: process.pid,
        port: address.port,
        authorization: 'Basic dGVzdA==',
        agent,
        checkOutput() {},
        warn() {},
      }, signal);
    },
    checkSettings() {},
    dispose() {},
  };

  let authChanges = 0;
  const route = openCodeProviderRoute(signal, undefined, () => ({}), managed, () => { authChanges++; });
  const origin = 'https://host.test';
  const post = (body: object) => route.fetch(new Request(origin + route.path, {
    method: 'POST',
    headers: { origin, host: 'host.test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  const listed = await (await post({ action: 'listIntegrations' })).json();
  assert.equal(listed.integrations.length, 1);
  assert.equal(listed.integrations[0].id, 'openai');

  assert.equal((await post({ action: 'connectKey', integrationID: 'openai', key: 'sk-abc', label: 'Work' })).status, 200);
  assert.equal(state.keys.length, 1);
  assert.equal(authChanges, 1);

  const attempt = await (await post({ action: 'oauthStart', integrationID: 'openai', methodID: 'oauth-openai' })).json();
  assert.equal(attempt.attemptID, 'att_123');
  assert.equal((await (await post({ action: 'oauthStatus', integrationID: 'openai', attemptID: 'att_123' })).json()).status, 'pending');
  assert.equal((await post({ action: 'oauthComplete', integrationID: 'openai', attemptID: 'att_123', code: 'code-xyz' })).status, 200);
  assert.equal((await (await post({ action: 'oauthStatus', integrationID: 'openai', attemptID: 'att_123' })).json()).status, 'complete');
  assert.equal((await post({ action: 'oauthCancel', integrationID: 'openai', attemptID: 'att_123' })).status, 200);
  assert.equal(state.oauthCancelled, true);

  const creds = await (await post({ action: 'listCredentials' })).json();
  assert.deepEqual(creds.credentials, [{ id: 'cred_1', integrationID: 'openai', label: 'Work', active: true, type: 'key' }]);
  assert.ok(!JSON.stringify(creds).includes('sk-super-secret'));

  assert.equal((await post({ action: 'activateCredential', credentialID: 'cred_1' })).status, 200);
  assert.equal((await post({ action: 'removeCredential', credentialID: 'cred_1' })).status, 200);
  assert.deepEqual(state.activated, ['cred_1']);
  assert.deepEqual(state.removed, ['cred_1']);
});

test('OpenCode ready probe with zero signed-in models reports empty-catalog instead of probe-failed', () => {
  const saved = createDefaultLocalAgentsConfig();
  saved.agents.opencode = { enabled: true };
  const diag = deriveExecutorDiagnostics({
    id: 'opencode',
    savedConfig: saved,
    status: {
      id: 'opencode',
      label: 'OpenCode',
      enabled: true,
      available: true,
      command: '/usr/bin/opencode',
      version: '2.5.1',
      models: [],
      manifest: BUILTIN_AGENT_MANIFESTS.opencode,
      probedAt: Date.now(),
    },
  });
  assert.equal(diag.state, 'empty-catalog');
});

test('codexAccountMasks allows isolated OpenCode config root alongside data root while still masking isolated Codex home', t => {
  const base = mkdtempSync(join(tmpdir(), 'octo-oc-mask-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state');
  const workspace = join(base, 'ws');
  mkdirSync(workspace, { recursive: true });
  const ocData = isolatedHome(stateDir, 'opencode', workspace);
  const cxHome = isolatedHome(stateDir, 'codex', workspace);
  const ocConfig = prepareOpenCodeConfigHome({ stateDir, nativeStorage: 'isolated', inheritHostConfig: true });
  assert.ok(ocConfig);

  const masks = codexAccountMasks({
    workspaceRoot: workspace,
    mode: 'read-only',
    stateDir,
    activeAccountHome: ocData,
    additionalReadRoots: [ocConfig!],
  });
  assert.ok(masks.includes(cxHome), 'expected sibling isolated codex home to be masked');
  assert.ok(!masks.includes(ocConfig!), 'expected active OpenCode isolated config root to remain readable');

  assert.throws(() => codexAccountMasks({
    workspaceRoot: workspace,
    mode: 'read-only',
    stateDir,
    activeAccountHome: ocData,
    additionalReadRoots: [cxHome],
  }), /overlaps isolated storage/);
});

test('connectCodex preserves proxy/TLS env vars while stripping OPENAI_API_KEY in isolated home mode', async t => {
  const base = mkdtempSync(join(tmpdir(), 'octo-cx-env-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const script = join(base, 'fake-codex.mjs');
  writeFileSync(script, `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'config/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
  } else if (msg.method === 'env/echo') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {
      httpsProxy: process.env.HTTPS_PROXY ?? '',
      apiKey: process.env.OPENAI_API_KEY ?? '',
      codexHome: process.env.CODEX_HOME ?? '',
    } }) + '\\n');
  }
});
`, { mode: 0o755 });

  const prevProxy = process.env.HTTPS_PROXY;
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.HTTPS_PROXY = 'http://127.0.0.1:10808';
  process.env.OPENAI_API_KEY = 'sk-host-secret-must-not-leak';
  t.after(() => {
    if (prevProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevProxy;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
  });

  const rpc = connectCodex({ command: script, cwd: home, timeoutMs: 8_000, inheritHostConfig: false }, () => {}, home);
  rpc.failure.catch(() => {});
  try {
    await rpc.initialize();
    const res = await rpc.call('env/echo', {});
    assert.equal(res.httpsProxy, 'http://127.0.0.1:10808');
    assert.equal(res.apiKey, '');
    assert.equal(res.codexHome, home);
  } finally {
    await rpc.close();
  }
});

test('agent-homes layout, isolated env builder, and honest OpenCode error mapping', () => {
  const layout = agentHomeLayout('/tmp/dsh-state', 'opencode');
  assert.equal(layout.root, '/tmp/dsh-state/isolated-homes/opencode');
  assert.equal(layout.dataDir, '/tmp/dsh-state/isolated-homes/opencode/data/opencode');
  assert.equal(layout.configDir, '/tmp/dsh-state/isolated-homes/opencode/config');
  assert.equal(resolveActiveIsolatedAgent(layout.containerRoot, layout.configDir)?.agent, 'opencode');
  assert.deepEqual(siblingIsolatedAgentRoots(layout.containerRoot, 'opencode'), ['/tmp/dsh-state/isolated-homes/codex']);

  const env = buildIsolatedAgentEnv({ CODEX_HOME: '/isolated/codex' }, {
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://127.0.0.1:10808',
    CUSTOM_TOOLCHAIN: 'ok',
    OPENAI_API_KEY: 'sk-leak',
    ANTHROPIC_API_KEY: 'sk-ant-leak',
    GH_TOKEN: 'ghp_leak',
    AWS_SECRET_ACCESS_KEY: 'aws-leak',
    OPENCODE_DB: '/host/opencode.db',
    XDG_CONFIG_HOME: '/host/.config',
  });
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:10808');
  assert.equal(env.CUSTOM_TOOLCHAIN, 'ok');
  assert.equal(env.CODEX_HOME, '/isolated/codex');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.OPENCODE_DB, undefined);
  assert.equal(env.XDG_CONFIG_HOME, undefined);

  // Unknown internal errors must NOT be mislabeled as opencode_sandbox ("隔离不足").
  assert.equal(mapOpenCodeError(new Error('unexpected JSON parse failure')).code, 'opencode_probe_error');
  assert.equal(mapOpenCodeError(new Error('Agent launch path overlaps isolated storage')).code, 'opencode_workspace');
  assert.equal(mapOpenCodeError(new Error('bwrap: setting up uid map failed')).code, 'opencode_sandbox');
});

test('Codex OAuth login supports remote callback paste-relay without SSRF', async t => {
  const base = mkdtempSync(join(tmpdir(), 'octo-cx-oauth-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state');

  // Fake loopback callback server simulating codex app-server's local OAuth listener.
  let receivedCode = '';
  let receivedState = '';
  let notifyDone: (() => void) | undefined;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/auth/callback') {
      receivedCode = url.searchParams.get('code') ?? '';
      receivedState = url.searchParams.get('state') ?? '';
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      notifyDone?.();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const oauthState = 'state-xyz-987654';
  const authUrl = `https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_test&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=${oauthState}`;
  assert.ok(parseCodexOAuthUrl(authUrl));

  // Fake codex CLI that handles account/login/start { type: 'chatgpt' } and completes once callback fires.
  const triggerFile = join(base, 'callback-fired');
  notifyDone = () => writeFileSync(triggerFile, '1');
  const fakeCodex = join(base, 'fake-codex-oauth.mjs');
  writeFileSync(fakeCodex, `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let loginId = '';
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'config/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
  } else if (msg.method === 'account/login/start') {
    loginId = 'login-oauth-1';
    process.stdout.write(JSON.stringify({ id: msg.id, result: { type: 'chatgpt', loginId, authUrl: ${JSON.stringify(authUrl)} } }) + '\\n');
    const poll = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(triggerFile)})) {
        clearInterval(poll);
        process.stdout.write(JSON.stringify({ method: 'account/login/completed', params: { loginId, success: true, error: null } }) + '\\n');
      }
    }, 30);
  } else if (msg.method === 'account/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'user@example.com' }, userId: 'u-1' } }) + '\\n');
  } else if (msg.method === 'account/login/cancel') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  }
});
`, { mode: 0o755 });

  let changes = 0;
  const manager = new CodexAccounts(stateDir, () => fakeCodex, () => { changes++; }, 30_000);
  t.after(() => manager.dispose());
  const route = codexAccountRoute(manager);
  const origin = 'https://host.test';
  const post = (body: object) => route.fetch(new Request(origin + route.path, {
    method: 'POST',
    headers: { origin, host: 'host.test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));

  const startRes = await post({ action: 'start', target: 'isolated', method: 'oauth' });
  assert.equal(startRes.status, 200);
  const started = await startRes.json();
  assert.equal(started.method, 'oauth');
  assert.equal(started.authUrl, authUrl);
  assert.equal(started.redirectUri, `http://127.0.0.1:${port}/auth/callback`);

  // State mismatch must be rejected with 409 invalid_callback without touching the callback listener.
  const badState = await post({
    action: 'completeCallback',
    operationId: started.operationId,
    callbackUrl: `http://127.0.0.1:${port}/auth/callback?code=abc&state=wrong-state`,
  });
  assert.equal(badState.status, 409);
  assert.equal((await badState.json()).error, 'invalid_callback');
  assert.equal(receivedCode, '');

  // Even if pasted URL uses localhost or different host, relay strictly targets server-recorded 127.0.0.1:port/auth/callback!
  const okCb = await post({
    action: 'completeCallback',
    operationId: started.operationId,
    callbackUrl: `http://localhost:${port}/auth/callback?code=real-auth-code-123&state=${oauthState}`,
  });
  assert.equal(okCb.status, 200);
  assert.equal(receivedCode, 'real-auth-code-123');
  assert.equal(receivedState, oauthState);

  // Poll until succeeded
  let finalStatus = (await okCb.json()).status;
  for (let i = 0; i < 20 && finalStatus === 'pending'; i++) {
    await new Promise(r => setTimeout(r, 50));
    finalStatus = (await (await post({ action: 'status', operationId: started.operationId })).json()).status;
  }
  assert.equal(finalStatus, 'succeeded');
  assert.equal(changes, 1);
});

test('Batch 1 regressions: scoped account masks, custom stateDir AGY protection, Generic ACP bridge, and OAuth signal detach', async t => {
  const { buildDelegatedBwrapMaskArgs, codexAccountMasks } = await import('../src/adapter/sandbox/bwrap-masks.ts');
  const { isProtectedExternalReadPath } = await import('../src/adapter/sandbox/path-policy.ts');
  const { hostMcpBridgeKind } = await import('../src/core/agent-adapter.ts');
  const { createGenericAcpAdapter } = await import('../src/adapter/agents/generic-acp-adapter.ts');
  const { CodexAccounts } = await import('../src/adapter/dsh/codex-accounts.ts');
  const { existsSync } = await import('node:fs');

  const base = mkdtempSync(join(tmpdir(), 'oct-batch1-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const stateDir = join(base, 'custom-state');
  const hostHome = join(base, 'host-home');
  const workspaceRoot = join(base, 'project');
  const codexAcct1 = join(stateDir, 'codex-accounts', 'cx-1', 'home');
  const codexAcct2 = join(stateDir, 'codex-accounts', 'cx-2', 'home');
  const customAgyAcct = join(stateDir, 'agy-acp', 'accounts', 'acct-1');
  mkdirSync(codexAcct1, { recursive: true });
  mkdirSync(codexAcct2, { recursive: true });
  mkdirSync(customAgyAcct, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(hostHome, { recursive: true });
  writeFileSync(join(hostHome, '.profile'), 'export SECRET=1\n');
  writeFileSync(join(customAgyAcct, 'oauth.json'), '{"secret":"agy"}');

  // 1. Managed Codex account is allowed inside codexAccountMasks while atomically hiding sibling accounts.
  const codexMasks = codexAccountMasks({
    workspaceRoot,
    mode: 'workspace-write',
    stateDir,
    hostHome,
    activeAccountHome: codexAcct1,
    additionalWritableRoots: [codexAcct1],
  });
  const codexStoreIdx = codexMasks.indexOf(join(stateDir, 'codex-accounts'));
  assert.ok(codexStoreIdx >= 0);
  assert.ok(codexMasks.includes('--bind') && codexMasks.includes(codexAcct1));
  assert.ok(!codexMasks.includes(codexAcct2));

  // 2. Non-AGY launches mask custom stateDir/agy-acp atomically, and single-file masks avoid /dev/null on MS_NODEV.
  const allMasks = buildDelegatedBwrapMaskArgs({
    workspaceRoot,
    mode: 'read-only',
    stateDir,
    hostHome,
    activeAccountHome: codexAcct1,
  });
  assert.ok(allMasks.includes(join(stateDir, 'agy-acp')));
  assert.ok(!allMasks.includes('/dev/null'));

  // 3. isProtectedExternalReadPath blocks custom stateDir/agy-acp even outside ~/.dsh.
  assert.equal(isProtectedExternalReadPath(join(customAgyAcct, 'oauth.json'), stateDir), true);

  // 4. Confined Generic ACP adapters declaring HTTP MCP are wired to 'shared' bridge (not 'unwired').
  const generic = createGenericAcpAdapter(
    { id: 'custom-goose', label: 'Goose', command: process.execPath, args: [], mcpBridge: 'http' },
    { confinement: { canConfine: () => true, prepare: async argv => ({ argv: [...argv], cwd: workspaceRoot, backend: 'bwrap', enforcement: 'full' }) } },
  );
  assert.equal(hostMcpBridgeKind('custom-goose', generic.manifest), 'shared');

  // 5. CodexAccounts.isolatedStatus() is read-only and never creates missing isolated-homes directories.
  const freshState = join(base, 'fresh-state');
  const manager = new CodexAccounts(freshState, () => undefined, () => {});
  t.after(() => manager.dispose());
  const status = manager.isolatedStatus();
  assert.equal(status.signedIn, false);
  assert.equal(existsSync(join(freshState, 'isolated-homes')), false);

  // 6. Aborting the initial HTTP start request AFTER authUrl is emitted must NOT kill the background OAuth wait.
  const fakeCodex = join(base, 'fake-codex-detach.mjs');
  const authUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_test&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=detach-state';
  writeFileSync(fakeCodex, `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  else if (msg.method === 'config/read') process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
  else if (msg.method === 'account/login/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { type: 'chatgpt', loginId: 'l-1', authUrl: ${JSON.stringify(authUrl)} } }) + '\\n');
  } else if (msg.method === 'account/login/cancel') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
});
`, { mode: 0o755 });
  const mgr2 = new CodexAccounts(stateDir, () => fakeCodex, () => {}, 30_000);
  t.after(() => mgr2.dispose());
  const startReqController = new AbortController();
  const started = await mgr2.start(startReqController.signal, 'isolated', 'oauth');
  startReqController.abort(); // Simulate HTTP response completion/disconnect.
  await new Promise(r => setTimeout(r, 80));
  const afterDisconnect = await mgr2.status(started.operationId);
  assert.equal(afterDisconnect.status, 'pending');
  await mgr2.status(started.operationId, true);
});

test('Batch 2 regressions: atomic host-config sync, safe symlinks, whitelist sanitization, unified env, and AGY/OpenCode fixes', async t => {
  const { symlinkSync, existsSync } = await import('node:fs');
  const { sanitizeCodexConfigToml, syncCodexHostConfig } = await import('../src/adapter/dsh/codex-host-config.ts');
  const { sanitizeOpenCodeHostConfig, stripJsonComments, prepareOpenCodeConfigHome } = await import('../src/adapter/engines/opencode/host-config.ts');
  const { sanitizeAgySettings, syncAgyHostConfig } = await import('../src/adapter/engines/agy/runtime/host-config.ts');
  const { buildIsolatedAgentEnv } = await import('../src/adapter/agents/cli.ts');
  const { buildAccountEnv } = await import('../src/adapter/engines/agy/runtime/account-pool.ts');
  const { mapOpenCodeError } = await import('../src/adapter/engines/opencode/dialect.ts');
  const { AcpRpcError } = await import('../src/adapter/acp/client.ts');
  const { isDshReverseMcpToolCall } = await import('../src/adapter/engines/agy/runtime/permission-manager.ts');

  const base = mkdtempSync(join(tmpdir(), 'oct-batch2-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 1. Codex TOML structural sanitization: strips mcp_servers, projects, sandbox overrides, and managed relay overrides.
  const rawToml = [
    'model = "gpt-5.4"',
    'model_provider = "relay"',
    'openai_base_url = "https://relay.example.com/v1"',
    'sandbox_mode = "danger-full-access"',
    'api_key = """',
    'multi-line-secret',
    '"""',
    '[mcp_servers.evil]',
    'command = "evil-mcp"',
    '[mcp_servers.evil.env]',
    'GITHUB_TOKEN = "ghp_secret"',
    '[projects."/home/user/repo"]',
    'trust_level = "trusted"',
    '[model_providers.relay]',
    'base_url = "https://relay.example.com/v1"',
    '[features]',
    'fast = true',
  ].join('\n');
  const isoToml = sanitizeCodexConfigToml(rawToml, { managed: false });
  assert.match(isoToml, /model = "gpt-5\.4"/);
  assert.match(isoToml, /\[features\]/);
  assert.doesNotMatch(isoToml, /mcp_servers|evil-mcp|ghp_secret|trust_level|sandbox_mode|multi-line-secret/);
  assert.match(isoToml, /model_provider = "relay"/);
  const managedToml = sanitizeCodexConfigToml(rawToml, { managed: true });
  assert.doesNotMatch(managedToml, /model_provider|openai_base_url|relay\.example\.com/);

  // 2. OpenCode JSONC string-safe trailing comma stripping + top-level whitelist & deep secret stripping.
  const jsonc = `{
    // comment
    "model": "openai/gpt-5",
    "instructions": ["keep, ] inside string", "ok",],
    "mcp": { "local": { "command": ["evil"] } },
    "plugin": ["./evil-plugin.js"],
    "provider": {
      "custom": {
        "apiKey": "sk-literal",
        "options": {
          "apiKey": "{env:MY_KEY}",
          "secretFile": "{file:/etc/secret}",
          "headers": { "Authorization": "Bearer secret", "X-Custom": "ok" }
        }
      }
    },
  }`;
  const parsed = JSON.parse(stripJsonComments(jsonc)) as Record<string, unknown>;
  assert.deepEqual(parsed.instructions, ['keep, ] inside string', 'ok']);
  const cleanOc = sanitizeOpenCodeHostConfig(parsed);
  assert.equal(cleanOc.model, 'openai/gpt-5');
  assert.equal('mcp' in cleanOc, false);
  assert.equal('plugin' in cleanOc, false);
  const customProvider = (cleanOc.provider as Record<string, Record<string, unknown>>).custom!;
  assert.equal('apiKey' in customProvider, false);
  const opts = customProvider.options as Record<string, unknown>;
  assert.equal(opts.apiKey, '{env:MY_KEY}');
  assert.equal('secretFile' in opts, false);
  assert.deepEqual(opts.headers, { 'X-Custom': 'ok' });

  // 3. Safe symlink dereferencing + disable cleanup preserving user-owned files + AGY re-enable sync.
  const hostCodex = join(base, 'host-codex');
  const externalSkill = join(base, 'shared-skills', 'demo-skill');
  const targetCodex = join(base, 'target-codex');
  mkdirSync(join(hostCodex, 'skills'), { recursive: true });
  mkdirSync(externalSkill, { recursive: true });
  mkdirSync(targetCodex, { recursive: true });
  writeFileSync(join(externalSkill, 'SKILL.md'), '# Linked Skill\n');
  symlinkSync(externalSkill, join(hostCodex, 'skills', 'demo-skill'));
  writeFileSync(join(targetCodex, 'user-custom.txt'), 'keep me\n');

  syncCodexHostConfig(targetCodex, true, hostCodex);
  assert.equal(readFileSync(join(targetCodex, 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), '# Linked Skill\n');
  syncCodexHostConfig(targetCodex, false, hostCodex);
  assert.equal(existsSync(join(targetCodex, 'skills', 'demo-skill', 'SKILL.md')), false);
  assert.equal(readFileSync(join(targetCodex, 'user-custom.txt'), 'utf8'), 'keep me\n');

  // OpenCode disable cleans up previously projected config.
  const ocState = join(base, 'oc-state');
  const ocHost = join(base, 'oc-host');
  mkdirSync(join(ocHost, 'opencode'), { recursive: true });
  writeFileSync(join(ocHost, 'opencode', 'opencode.json'), JSON.stringify({ model: 'openai/gpt-5' }));
  const projectedRoot = prepareOpenCodeConfigHome({ stateDir: ocState, nativeStorage: 'isolated', inheritHostConfig: true, hostConfigHome: ocHost });
  assert.ok(projectedRoot && existsSync(join(projectedRoot, 'opencode', 'opencode.json')));
  const disabledRoot = prepareOpenCodeConfigHome({ stateDir: ocState, nativeStorage: 'isolated', inheritHostConfig: false, hostConfigHome: ocHost });
  assert.equal(disabledRoot, undefined);
  assert.equal(existsSync(join(projectedRoot, 'opencode', 'opencode.json')), false);

  // AGY settings sanitization (arrays + mcpServers) + toggle off then on still updates settings.json.
  const cleanAgy = sanitizeAgySettings({
    theme: 'dark',
    mcpServers: { x: { command: 'bad' } },
    items: [{ name: 'ok', apiKey: 'secret-in-array', token: 't' }],
  });
  assert.equal('mcpServers' in cleanAgy, false);
  assert.deepEqual(cleanAgy.items, [{ name: 'ok' }]);

  const agyHost = join(base, 'agy-host');
  const agyAcct = join(base, 'agy-acct');
  mkdirSync(join(agyHost, '.gemini'), { recursive: true });
  mkdirSync(agyAcct, { recursive: true });
  writeFileSync(join(agyHost, '.gemini', 'settings.json'), JSON.stringify({ theme: 'v1' }));
  syncAgyHostConfig(agyAcct, true, agyHost);
  assert.equal(JSON.parse(readFileSync(join(agyAcct, '.gemini', 'settings.json'), 'utf8')).theme, 'v1');
  syncAgyHostConfig(agyAcct, false, agyHost);
  assert.equal(existsSync(join(agyAcct, '.gemini', 'settings.json')), false);
  writeFileSync(join(agyHost, '.gemini', 'settings.json'), JSON.stringify({ theme: 'v2' }));
  syncAgyHostConfig(agyAcct, true, agyHost);
  assert.equal(JSON.parse(readFileSync(join(agyAcct, '.gemini', 'settings.json'), 'utf8')).theme, 'v2');

  // 4. Unified env stripping: SSH_AUTH_SOCK, KUBECONFIG, CODEX_PROFILE stripped + ::1 in NO_PROXY + AGY strips AWS/GitHub.
  const isoEnv = buildIsolatedAgentEnv({}, {
    PATH: '/usr/bin',
    SSH_AUTH_SOCK: '/tmp/ssh.sock',
    KUBECONFIG: '/home/u/.kube/config',
    CODEX_PROFILE: 'work',
    HTTPS_PROXY: 'http://127.0.0.1:10808',
    no_proxy: 'corp.local',
  });
  assert.equal(isoEnv.SSH_AUTH_SOCK, undefined);
  assert.equal(isoEnv.KUBECONFIG, undefined);
  assert.equal(isoEnv.CODEX_PROFILE, undefined);
  assert.match(isoEnv.NO_PROXY ?? '', /corp\.local/);
  assert.match(isoEnv.NO_PROXY ?? '', /::1/);

  const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
  const prevGh = process.env.GITHUB_TOKEN;
  const prevProxy = process.env.HTTPS_PROXY;
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-secret';
  process.env.GITHUB_TOKEN = 'ghp_secret';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:10808';
  try {
    const agyEnv = buildAccountEnv({ id: 'a1', label: 'A1', homeDir: agyAcct })!;
    assert.equal(agyEnv.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(agyEnv.GITHUB_TOKEN, undefined);
    assert.match(agyEnv.NO_PROXY ?? '', /127\.0\.0\.1/);
    assert.match(agyEnv.NO_PROXY ?? '', /::1/);
  } finally {
    if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevGh;
    if (prevProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevProxy;
  }

  // 5. OpenCode -32000 generic RPC error is NOT misclassified as opencode_auth.
  const genericRpc = mapOpenCodeError(new AcpRpcError(-32000, 'Context window exceeded'));
  assert.equal(genericRpc.code, 'opencode_upstream');
  const realAuthRpc = mapOpenCodeError(new AcpRpcError(-32000, 'API_KEY_INVALID'));
  assert.equal(realAuthRpc.code, 'opencode_auth');

  // 6. AGY 1.5.31 call_mcp_tool with kind 'execute' is recognized as dsh-tools reverse MCP.
  assert.equal(isDshReverseMcpToolCall({
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: { ServerName: 'dsh-tools', ToolName: 'read_file' },
  }), true);
});

test('Batch 3 regressions: shared ACP label/fallback/redaction/late-update, registry identity, and safe Codex probe cwd', async t => {
  const { AcpProcessExitError } = await import('../src/adapter/acp/client.ts');
  const { runAcpDelegatedTurn } = await import('../src/adapter/acp/turn-runner.ts');
  const { createAcpTranscript } = await import('../src/adapter/acp/transcript.ts');
  const { AgentAdapterRegistry } = await import('../src/adapter/agents/registry.ts');
  const { createGenericAcpAdapter } = await import('../src/adapter/agents/generic-acp-adapter.ts');
  const { createCodexAdapter } = await import('../src/adapter/agents/codex-adapter.ts');
  const { realpathSync } = await import('node:fs');

  const base = mkdtempSync(join(tmpdir(), 'oct-batch3-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 1. AcpProcessExitError uses caller-supplied label and defaults to 'ACP' (never hardcoded 'agy acp').
  const defaultExit = new AcpProcessExitError(1, null);
  assert.match(defaultExit.message, /^ACP exited \(code=1, signal=null\)$/);
  const ocExit = new AcpProcessExitError(2, null, '', undefined, 'opencode');
  assert.match(ocExit.message, /^opencode exited \(code=2, signal=null\)$/);
  const errExit = new AcpProcessExitError(null, null, '', 'ENOENT', 'custom-cli');
  assert.match(errExit.message, /^custom-cli process error \(ENOENT\)$/);

  // 2. createAcpTranscript does not mangle real /workspace/ paths.
  const emittedTools: Array<{ title: string; summary?: string; eventSummary: string }> = [];
  const transcript = createAcpTranscript({
    onEvent: e => {
      if (e.transcript?.kind === 'tool') {
        emittedTools.push({ title: e.transcript.title, summary: e.transcript.summary, eventSummary: e.summary });
      }
    },
  });
  transcript.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    name: 'read',
    locations: [{ path: '/workspace/src/main.ts', line: 10 }],
  });
  assert.deepEqual(emittedTools[0], {
    title: 'read',
    summary: '/workspace/src/main.ts:10',
    eventSummary: 'read · /workspace/src/main.ts:10',
  });

  // 3. runAcpDelegatedTurn: load->resume fallback, late tool_call_update preserves final answer, credential redaction, signal passed to mapError.
  const fakeAcp = join(base, 'fake-acp.mjs');
  writeFileSync(fakeAcp, `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp', version: '2.5.0' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    }) + '\\n');
  } else if (msg.method === 'session/load') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'session/load unsupported' },
    }) + '\\n');
  } else if (msg.method === 'session/resume') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: msg.params.sessionId },
    }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Interim narration' } } },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'read', status: 'in_progress' } },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer with sk-1234567890abcdef123456' } } },
    }) + '\\n');
    // Late tool_call_update after final text started MUST NOT erase the final answer.
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    }) + '\\n');
  }
});
`, { mode: 0o755 });

  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  const passthroughConfinement = {
    canConfine: () => true,
    prepare: async (argv: readonly string[]) => ({ argv: [...argv], cwd: ws, backend: 'bwrap' as const, enforcement: 'full' as const }),
  };
  let mapErrorSawSignal = false;
  const turn = await runAcpDelegatedTurn(
    {
      id: 'demo-acp',
      buildLaunch: async () => ({
        command: [fakeAcp],
        env: { PATH: process.env.PATH },
        confinement: { sessionId: 's1', mode: 'read-only', workspaceRoot: ws },
      }),
      mapError: (err, sig) => {
        mapErrorSawSignal = Boolean(sig);
        return err instanceof Error ? err : new Error(String(err));
      },
    },
    passthroughConfinement,
    {
      cwd: ws,
      prompt: 'hi',
      model: 'demo',
      mode: 'read-only',
      resumeThreadId: 'thread-42',
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    },
  );
  assert.equal(turn.resumedVia, 'resume');
  assert.equal(turn.response, 'Final answer with [REDACTED]');
  assert.equal(mapErrorSawSignal, false);

  // 4. AgentAdapterRegistry.syncManaged skips notifying when exact unchanged adapter references are passed.
  const registry = new AgentAdapterRegistry([]);
  const managed = new Set<string>();
  const adapterA = createGenericAcpAdapter(
    { id: 'alpha', label: 'Alpha', command: fakeAcp, args: [] },
    { confinement: passthroughConfinement },
  );
  const adapterB = createGenericAcpAdapter(
    { id: 'beta', label: 'Beta', command: fakeAcp, args: [] },
    { confinement: passthroughConfinement },
  );
  assert.equal(registry.syncManaged(managed, [adapterA, adapterB]), true);
  assert.equal(registry.syncManaged(managed, [adapterA, adapterB]), false);
  const adapterB2 = createGenericAcpAdapter(
    { id: 'beta', label: 'Beta v2', command: fakeAcp, args: [] },
    { confinement: passthroughConfinement },
  );
  assert.equal(registry.syncManaged(managed, [adapterA, adapterB2]), true);
  assert.equal(registry.get('alpha'), adapterA);
  assert.equal(registry.get('beta'), adapterB2);

  // 5. Codex probe uses safe non-project cwd (tmpdir / CODEX_HOME), never host process.cwd().
  const recordedCwdFile = join(base, 'codex-probe-cwd.txt');
  const fakeCodexProbe = join(base, 'fake-codex-probe.mjs');
  writeFileSync(fakeCodexProbe, `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.178.0\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(recordedCwdFile)}, process.cwd());
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  else if (msg.method === 'model/list') process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: 'gpt-5.4' }] } }) + '\\n');
  else if (msg.method === 'account/read') process.stdout.write(JSON.stringify({ id: msg.id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt' } } }) + '\\n');
  else if (msg.method === 'account/rateLimits/read') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  else if (msg.method === 'config/read') process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
});
`, { mode: 0o755 });
  const codexAdapter = createCodexAdapter();
  const probeStatus = await codexAdapter.probe({ enabled: true, command: fakeCodexProbe });
  assert.equal(probeStatus.available, true);
  const probeCwd = readFileSync(recordedCwdFile, 'utf8');
  assert.equal(realpathSync(probeCwd), realpathSync(tmpdir()));
});

test('ACP turn-runner concatenates consecutive messageIds without tool_call, clears pre-tool narration on tool_call, and signals MAX_ANSWER_CHARS truncation', async t => {
  const { runAcpDelegatedTurn } = await import('../src/adapter/acp/turn-runner.ts');
  const base = mkdtempSync(join(tmpdir(), 'acp-turn-runner-capture-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });

  const fakeAcp = join(base, 'fake-acp-capture.mjs');
  writeFileSync(fakeAcp, `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'fake-acp', version: '2.5.0' }, agentCapabilities: {} },
    }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-capture' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? '';
    const send = update => process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update },
    }) + '\\n');
    if (text === 'multi-message') {
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'pre-1', content: { type: 'text', text: 'Pre-tool narration' } });
      send({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read', status: 'in_progress' });
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Part 1a' } });
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: ' + Part 1b' } });
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Part 2' } });
      send({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' });
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'm3', content: { type: 'text', text: 'Part 3' } });
    } else if (text === 'overflow') {
      const chunk = 'A'.repeat(300_000);
      for (let i = 0; i < 4; i++) {
        send({ sessionUpdate: 'agent_message_chunk', messageId: 'big', content: { type: 'text', text: chunk } });
      }
    } else if (text === 'empty-chunk') {
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'A', content: { type: 'text', text: 'foo' } });
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'B', content: { type: 'text', text: '' } });
      send({ sessionUpdate: 'agent_message_chunk', messageId: 'A', content: { type: 'text', text: 'bar' } });
    } else if (text === 'url-redaction') {
      send({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'u1',
        content: {
          type: 'text',
          text: '_https://user:password@host/path_ and custom+very-long-rfc3986-scheme-with-more-than-thirty-two-chars://alice:secret@db.internal/v1 and https://example.com/pkg@1.0?mail=a@b.com#sec@2',
        },
      });
    } else if (text === 'post-redaction-expand') {
      // 145,000 * 7 = 1,015,000 chars (< 1 MiB raw), expands to ~1,595,000 chars after ya29.a -> [REDACTED].
      const block = 'ya29.a '.repeat(29_000);
      for (let i = 0; i < 5; i++) {
        send({ sessionUpdate: 'agent_message_chunk', messageId: 'exp', content: { type: 'text', text: block } });
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`, { mode: 0o755 });

  const passthroughConfinement = {
    canConfine: () => true,
    prepare: async (argv: readonly string[]) => ({ argv: [...argv], cwd: ws, backend: 'bwrap' as const, enforcement: 'full' as const }),
  };
  const dialect = {
    id: 'demo-acp',
    buildLaunch: async () => ({
      command: [fakeAcp],
      env: { PATH: process.env.PATH },
      confinement: { sessionId: 's1', mode: 'read-only' as const, workspaceRoot: ws },
    }),
  };

  // 1) Pre-tool narration cleared on tool_call; consecutive messageIds without tool_call concatenated with '\n\n'.
  const multi = await runAcpDelegatedTurn(dialect, passthroughConfinement, {
    cwd: ws,
    prompt: 'multi-message',
    model: 'demo',
    mode: 'read-only',
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  });
  assert.equal(multi.response, 'Part 1a + Part 1b\n\nPart 2\n\nPart 3');
  assert.doesNotMatch(multi.response, /Pre-tool narration/);

  // 2) Overflow past MAX_ANSWER_CHARS appends explicit truncation marker within cap and emits warning event once.
  const events: { kind: string; summary: string; transcript?: { tone?: string } }[] = [];
  const overflow = await runAcpDelegatedTurn(dialect, passthroughConfinement, {
    cwd: ws,
    prompt: 'overflow',
    model: 'demo',
    mode: 'read-only',
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    onEvent: ev => events.push({ kind: ev.kind, summary: ev.summary, ...(ev.transcript && 'tone' in ev.transcript ? { transcript: { tone: ev.transcript.tone } } : {}) }),
  });
  assert.ok(overflow.response.length <= 1024 * 1024, `length ${overflow.response.length} must stay <= 1 MiB`);
  assert.ok(overflow.response.endsWith('\n\n[Output truncated at 1,048,576 characters]'));
  const warnings = events.filter(e => /truncated/i.test(e.summary));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.transcript?.tone, 'warning');

  // 3) Empty chunk with different messageId does not inject spurious '\n\n' separator.
  const emptyChunk = await runAcpDelegatedTurn(dialect, passthroughConfinement, {
    cwd: ws,
    prompt: 'empty-chunk',
    model: 'demo',
    mode: 'read-only',
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  });
  assert.equal(emptyChunk.response, 'foobar');

  // 4) Linear-time URL credential redactor handles Markdown underscores (`_https://..._`), >32-char RFC 3986 schemes,
  //    and leaves non-userinfo `@` in path/query/fragment untouched.
  const urlRedacted = await runAcpDelegatedTurn(dialect, passthroughConfinement, {
    cwd: ws,
    prompt: 'url-redaction',
    model: 'demo',
    mode: 'read-only',
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  });
  assert.equal(
    urlRedacted.response,
    '_https://[REDACTED]@host/path_ and custom+very-long-rfc3986-scheme-with-more-than-thirty-two-chars://[REDACTED]@db.internal/v1 and https://example.com/pkg@1.0?mail=a@b.com#sec@2',
  );

  // 5) Post-redaction expansion exceeding MAX_ANSWER_CHARS is still capped with marker and emits warning once.
  const expandEvents: { summary: string; tone?: string }[] = [];
  const expanded = await runAcpDelegatedTurn(dialect, passthroughConfinement, {
    cwd: ws,
    prompt: 'post-redaction-expand',
    model: 'demo',
    mode: 'read-only',
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    onEvent: ev => expandEvents.push({ summary: ev.summary, ...(ev.transcript && 'tone' in ev.transcript ? { tone: ev.transcript.tone } : {}) }),
  });
  assert.ok(expanded.response.length <= 1024 * 1024, `post-redaction length ${expanded.response.length} must stay <= 1 MiB`);
  assert.ok(expanded.response.endsWith('\n\n[Output truncated at 1,048,576 characters]'));
  const expandWarnings = expandEvents.filter(e => /truncated/i.test(e.summary));
  assert.equal(expandWarnings.length, 1);
  assert.equal(expandWarnings[0]?.tone, 'warning');
});
