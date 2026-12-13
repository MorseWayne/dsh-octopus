import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { LocalAgentStatus } from '../src/core/local-agents.ts';
import { manageAccounts } from '../src/ui/account-client.ts';

const accountId = 'oc-' + 'a'.repeat(32);
const row = { accountId, label: 'Studio', enabled: true, explicitOnly: true as const, busy: true };
const model = 'opencode/premium';
const candidate = { id: model, label: model, efforts: [], openCode: { origin: 'zen', anonymous: false, price: 'paid' } as const };
const status: LocalAgentStatus = { id: 'opencode', enabled: true, available: true, command: '/fixture/opencode', version: '2.5.1', probedAt: Date.now(),
  label: 'OpenCode', accounts: [{ ...row, models: ['opencode/big-pickle'], modelsComplete: true }], models: [
    { id: 'opencode/big-pickle', label: 'Keyless', efforts: [] }, candidate,
    { ...candidate, id: 'opencode/other', openCode: { ...candidate.openCode, origin: 'local' } },
    { ...candidate, id: 'opencode/unknown', openCode: { ...candidate.openCode, price: 'unknown' } },
  ] };
const origin = 'https://settings.test';
const list = { accounts: [row], limit: 16, canGrantPaid: true };
const access = { list, savedEnabled: true, live: true, status, expiresAt: Date.now() + 60_000 };
const grant = { action: 'grantPaid' as const, accountId, model, confirmCharges: true as const };
const revoke = { action: 'revokePaid' as const, accountId, model };
const expiresAt = Date.now() + 60_000;

test('payment actions require a fresh trusted Zen choice, sanitize responses and permit stale revocation', async t => {
  for (const name of ['document', 'location']) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, name, saved);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  Object.assign(globalThis, { document: { baseURI: origin + '/' }, location: { origin } });
  const signal = new AbortController().signal;
  const calls: unknown[] = [];
  const secret = 'private-credential';
  const posted = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, origin + '/api/octopus/accounts/opencode');
    assert.equal(init.method, 'POST');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.credentials, 'same-origin');
    const body = JSON.parse(String(init.body));
    calls.push(body);
    return Response.json({ ...list, accounts: [{ ...row, apiKey: secret, paidModels:
      body.action === 'grantPaid' ? [{ model, expiresAt, keyHash: secret }] : [] }] });
  });
  for (const patch of [{ live: false }, { expiresAt: 1 }, { savedEnabled: false }, { list: { ...list, canGrantPaid: false } }])
    await assert.rejects(manageAccounts('opencode', grant, signal, { ...access, ...patch }));
  for (const id of ['opencode/other', 'opencode/unknown', 'opencode/big-pickle', 'opencode/absent'])
    await assert.rejects(manageAccounts('opencode', { ...grant, model: id }, signal, access));
  await assert.rejects(manageAccounts('codex', grant, signal, access));
  await assert.rejects(manageAccounts('codex', revoke, signal, access));
  assert.equal(posted.mock.callCount(), 0);
  const result = await manageAccounts('opencode', grant, signal, access);
  assert.deepEqual(result.accounts[0]?.paidModels, [{ model, expiresAt }]);
  assert.ok(!JSON.stringify(result).includes(secret));
  const removed = await manageAccounts('opencode', revoke, signal);
  assert.equal(removed.accounts[0]?.paidModels, undefined);
  assert.deepEqual(calls, [grant, revoke]);
  posted.mock.mockImplementation(async () => Response.json(list));
  await assert.rejects(manageAccounts('opencode', grant, signal, access), { status: 502 });
});

// Load just this TSX component in memory, without building the client.
async function loadEditor(stateful = false) {
  const url = new URL('../src/ui/OpenCodePaidModels.tsx', import.meta.url);
  const moduleId = url.href + (stateful ? '?stateful' : '');
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      // Exercise the paid editor's controlled selection in isolation. The real
      // portal, filtering and click are checked by the accounts-verify flow.
      if (context.parentURL === moduleId && specifier === './OctopusSelect.tsx') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
          export function OctopusSelect({value, options, placeholder}) {
            return [value || placeholder, ...options.map(o => o.value)].join(' ');
          }
        `) };
      }
      if (context.parentURL === moduleId && stateful && specifier === 'react') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
          const state = [];
          let cursor = 0;
          export function useState(initial) {
            const i = cursor++;
            if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
            return [state[i], value => state[i] = value];
          }
          export function useEffect() { cursor = 0; }
        `) };
      }
      return next(specifier, context);
    },
    load(specifier, context, next) {
      if (specifier !== moduleId) return next(specifier, context);
      const { outputText } = ts.transpileModule(readFileSync(url, 'utf8'), {
        fileName: url.pathname, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      });
      return { format: 'module', source: outputText, shortCircuit: true };
    },
  });
  return (await import(moduleId).finally(() => hooks.deregister())).OpenCodePaidModels;
}

test('paid Zen account editor has no default choice and keeps revocation visible when detection expires', async () => {
  const OpenCodePaidModels = await loadEditor();
  for (const zh of [true, false]) {
    const props = { row, zh, status, busy: false, disabled: false, expiresAt, onChange: assert.fail, onCancel: assert.fail };
    const editor = renderToStaticMarkup(createElement(OpenCodePaidModels, props));
    assert.match(editor, zh ? /请选择模型/ : /Select a model/);
    assert.match(editor, /opencode\/premium/);
    assert.doesNotMatch(editor, /opencode\/(other|unknown|big-pickle)|type="password"/);
    assert.match(editor, /class="dtr-primary" disabled/);
    assert.match(editor, zh ? /24 小时.*不设金额上限/ : /24 hours without a spending cap/);
    const active = renderToStaticMarkup(createElement(OpenCodePaidModels, { ...props, status: undefined, expiresAt: 1,
      row: { ...row, paidModels: [{ model, expiresAt }] } }));
    assert.match(active, zh ? /撤销 opencode\/premium/ : /Revoke opencode\/premium/);
    assert.doesNotMatch(active, /dtr-primary/);
  }
});

test('selecting or changing a model does not grant consent, confirmation is scoped to the visible pair', async () => {
  const editor = await loadEditor(true);
  const actions: unknown[] = [];
  const other = 'opencode/premium-2';
  const props = { row, zh: false, busy: false, disabled: false, expiresAt,
    status: { ...status, models: [...status.models, { ...candidate, id: other }] },
    onChange: (action: unknown) => actions.push(action), onCancel: assert.fail };
  function control(type: string, className?: string) {
    const find = (node: any): any => {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!node?.props) return;
      if ((node.type === type || node.type?.name === type) && (!className || node.props.className === className)) return node.props;
      return find(node.props.children);
    };
    return find(editor(props));
  }
  const authorize = () => control('button', 'dtr-primary');
  const picker = () => control('OctopusSelect');
  assert.equal(picker().value, '');
  assert.deepEqual(picker().options.map((option: {value: string}) => option.value), [model, other]);
  picker().onChange(other);
  assert.equal(authorize().disabled, true);
  control('input').onChange({ currentTarget: { checked: true } });
  assert.equal(authorize().disabled, false);
  picker().onChange(model);
  assert.equal(control('input').checked, false);
  authorize().onClick();
  assert.deepEqual(actions, []);
  control('input').onChange({ currentTarget: { checked: true } });
  authorize().onClick();
  assert.deepEqual(actions, [grant]);
});
