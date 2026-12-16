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
