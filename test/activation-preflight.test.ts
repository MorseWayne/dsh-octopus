import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { activationPreflightRoute, installActivationPreflight } from '../src/adapter/dsh/activation-preflight.ts';
import { ReviewedReadinessBlocked } from '../src/adapter/dsh/reviewed-readiness.ts';
import { activationPreflightUrl, readActivationPreflight } from '../src/ui/activation-preflight.ts';

const path = '/api/dsh-team-router/activation-preflight';
const request = (query = '?reviewer=api', method = 'GET'): Request => new Request(`http://localhost${path}${query}`, { method });

test('the preflight handler accepts one bounded reviewer ID and returns only reason codes without caching', async () => {
  const observed: string[] = [];
  const route = activationPreflightRoute(provider => {
    observed.push(provider);
    if (provider !== 'the api/测试') throw new ReviewedReadinessBlocked('roots-not-idle', 'PRIVATE_DETAILS');
  });
  assert.equal(route.path, path);
  assert.deepEqual(route.methods, ['GET']);
  const busy = await route.fetch(request());
  assert.equal(busy.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await busy.json(), { code: 'roots-not-idle' });
  assert.deepEqual(await (await route.fetch(request(`?reviewer=${encodeURIComponent('the api/测试')}`))).json(), { code: 'ready' });
  for (const invalid of ['', '?reviewer=', '?reviewer=%0Aapi', `?reviewer=${'a'.repeat(257)}`, '?reviewer=api&reviewer=other', '?reviewer=api&sessionId=do-not-read']) {
    assert.equal((await route.fetch(request(invalid))).status, 400);
  }
  assert.equal((await route.fetch(request(undefined, 'POST'))).status, 400);
  assert.deepEqual(observed, ['api', 'the api/测试']);
  const unexpected = await activationPreflightRoute(() => { throw new Error('RAW_EXCEPTION'); }).fetch(request());
  assert.deepEqual(await unexpected.json(), { code: 'unavailable' });
});

test('browser preflight follows the document base and never requests a different origin', () => {
  const url = activationPreflightUrl('https://example.test/mounted/app/', 'https://example.test', 'special/模型');
  assert.equal(url?.pathname, '/mounted/app/api/dsh-team-router/activation-preflight');
  assert.equal(url?.searchParams.get('reviewer'), 'special/模型');
  assert.equal(activationPreflightUrl('https://other.example.test/mounted/', 'https://example.test', 'api'), undefined);
  assert.equal(activationPreflightUrl('file:///a/index.html', 'null', 'api'), undefined);
  assert.equal(activationPreflightUrl('https://example.test/mounted/', 'https://example.test', '\n'), undefined);
});

test('browser preflight sends one credentialed same-origin GET and falls back silently for non-OK, redirects, or unknown answers', async () => {
  const base = { baseURI: 'https://example.test/mounted/', pageOrigin: 'https://example.test' };
  const signal = new AbortController().signal;
  let calls = 0;
  const env = (respond: () => Response): typeof base & { fetch: typeof fetch } => ({ ...base,
    fetch: async (input, init) => {
      calls++;
      assert.equal(String(input), 'https://example.test/mounted/api/dsh-team-router/activation-preflight?reviewer=api');
      assert.deepEqual(init, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal });
      return respond();
    },
  });
  assert.equal(await readActivationPreflight('api', signal, env(() => Response.json({ code: 'roots-not-idle' }))), 'roots-not-idle');
  for (const status of [401, 403, 404]) {
    assert.equal(await readActivationPreflight('api', signal, env(() => Response.json({ code: 'ready' }, { status }))), undefined);
  }
  assert.equal(await readActivationPreflight('api', signal, env(() => new Response('<html>'))), undefined);
  assert.equal(await readActivationPreflight('api', signal, env(() => Response.json({ code: 'newer-version' }))), undefined);
  assert.equal(await readActivationPreflight('api', signal, env(() => { throw new Error('redirect refused'); })), undefined);
  assert.equal(await readActivationPreflight('api', AbortSignal.abort(), env(() => { throw new Error('must not fetch'); })), undefined);
  assert.equal(calls, 7);
});

test('an unverified or duck-typed Connection never registers preflight', () => {
  let registered = false;
  installActivationPreflight({
    inject(_keys: string[], ready: (child: Pick<Context, 'get'>) => void) {
      ready({ get: () => ({ fetch: { register: () => { registered = true; } } }) } as never);
    },
  } as never);
  assert.equal(registered, false);
});

const hostRequire = process.env.DSH_INSTALL_DIR ? createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')) : createRequire(import.meta.url);
let installed: { Context: typeof Context; HostConnectionService: new (...args: any[]) => any; PiAiAdapter: new (...args: any[]) => any } | undefined;
try {
  const connection = '@deepseek-ai/dsh-client-connection', api = '@deepseek-ai/dsh-llm-pi-ai';
  if (hostRequire(`${connection}/package.json`).version === '0.2.3-alpha.4' && hostRequire(`${api}/package.json`).version === '0.2.3-alpha.4') {
    installed = { ...hostRequire('@deepseek-ai/cordis'), ...hostRequire(connection), ...hostRequire(api) };
  }
} catch { /* These exact alpha.4 packages are optional outside the real Host installation. */ }

test('alpha.4 owner boundary protects a live preflight and a busy root is observed without session contents or model I/O', { skip: !process.env.DSH_INSTALL_DIR && installed === undefined }, async () => {
  const { Context, HostConnectionService, PiAiAdapter } = installed!;
  const ctx = new Context();
  let connection: InstanceType<typeof HostConnectionService>;
  let busy = true;
  let observed = 0;
  const api = new PiAiAdapter({ profiles() { assert.fail('adapter methods must not run'); } });
  try {
    await ctx.plugin(hostRequire('@deepseek-ai/dsh-client-connection').ConnectionAuthentication);
    await ctx.plugin({ inject: ['connection.authentication'], apply(child) {
      child.provide('llm', {
        listProviders: () => [{ id: 'api' }], registration: () => ({ adapter: api }),
        listModels: () => assert.fail('preflight is not a catalog probe'), prepareCall: () => assert.fail('no model request permitted'),
      } as never);
      child.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'api', model: 'parent' }) } as never);
      child.provide('agents', {
        list: () => { observed++; return [{ status: busy ? 'running' : 'idle', model: { current: () => ({ provider: 'api', model: 'parent' }) }, session: {
          header: { origin: 'user' },
          get events() { return assert.fail('preflight may not read the session journal'); },
        } }]; },
      } as never);
      child.provide('tools', { selectRoot: () => ({}) } as never);
      connection = new HostConnectionService(child, []);
    }});
    await ctx.plugin({ inject: ['llm', 'agents', 'tools'], apply: installActivationPreflight });
    const fetch = connection!.createSharedFetchHandler('/api').fetch;
    assert.equal(connection!.admit({ headers: { host: 'localhost' } }).rejection, 401);
    assert.equal((await fetch(request(), { principal: { kind: 'synthetic-non-owner' } })).status, 403);
    assert.equal(observed, 0);
    assert.deepEqual(await (await fetch(request(), connection!.browserPeer)).json(), { code: 'roots-not-idle' });
    busy = false;
    assert.deepEqual(await (await fetch(request(), connection!.browserPeer)).json(), { code: 'root-runtime-unverified' });
    assert.deepEqual(await (await fetch(request('?reviewer=missing'), connection!.browserPeer)).json(), { code: 'reviewer-unregistered' });
    assert.equal(observed, 2);
  } finally { await ctx.fiber.dispose(); }
});
