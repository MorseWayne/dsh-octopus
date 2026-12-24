import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import { createPresetDefault } from '../src/ui/preset-default.ts';

function fixture() {
  let connected = true;
  let revision = 4;
  let selected = 'standard';
  let writable = true;
  let listener: (ns: string) => void = () => {};
  let reset = () => {};
  let connectionChange = () => {};
  let fail = '';
  let list = async () => ({ ok: true as const, value: { presets: [
    { id: 'standard', isDefault: selected === 'standard' },
    { id: 'octopus-coordinator', name: 'Octopus', isDefault: selected === 'octopus-coordinator' },
    { id: 'broken', isDefault: selected === 'broken', broken: 'missing dependency' },
  ] } });
  const writes: unknown[] = [];
  const remote = {
    agentPresets: { list: () => list() },
    settings: {
      describe: async () => ({ ok: true as const, value: { writable, namespaces: [{ ns: 'agent-preset-registry', revision }] } }),
      update: async (ns: string, value: { selectedDefault: string }, expected: number) => {
        writes.push([ns, value, expected]);
        if (fail) return { ok: false as const, error: { message: fail } };
        if (expected !== revision) return { ok: false as const, error: { message: 'revision conflict' } };
        selected = value.selectedDefault; revision++;
        return { ok: true as const, value: {} };
      },
    },
    $on: (_event: string, cb: typeof listener) => { listener = cb; return () => { listener = () => {}; }; },
  };
  const effects: (() => void)[] = [];
  const ctx = {
    remote,
    connection: { generation: { getSnapshot: () => connected ? {} : undefined, subscribe: (cb: () => void) => { connectionChange = cb; return () => {}; } } },
    on: (_event: string, cb: () => void) => { reset = cb; return () => {}; },
    effect: (cb: () => () => void) => { effects.push(cb()); },
    inject: (keys: string[], cb: (child: unknown) => void) => {
      assert.ok(
        JSON.stringify(keys) === JSON.stringify(['remote:agentPresets', 'remote:settings'])
        || JSON.stringify(keys) === JSON.stringify(['connection']),
        `Unexpected inject keys: ${JSON.stringify(keys)}`,
      );
      cb(ctx);
      return { dispose() {} };
    },
  };
  return { ctx: ctx as unknown as Context, writes, emit: (ns = 'agent-preset-registry') => listener(ns), reset: () => reset(),
    connect(value: boolean) { connected = value; connectionChange(); },
    external(id: string) { selected = id; revision++; },
    readOnly() { writable = false; },
    fail(value: string) { fail = value; },
    setList(value: typeof list) { list = value; },
  };
}

test('reads once for shared subscribers and confirms a revision-fenced write', async () => {
  const f = fixture(); const c = createPresetDefault(f.ctx); let notifications = 0;
  const stop = c.subscribe(() => notifications++); c.subscribe(() => notifications++);
  await tick();
  assert.equal(c.getSnapshot().status, 'ready');
  assert.equal(c.getSnapshot().presets[0]?.isDefault, true);
  const snapshot = c.getSnapshot(); assert.equal(c.getSnapshot(), snapshot);
  await c.select('octopus-coordinator');
  assert.deepEqual(f.writes, [['agent-preset-registry', { selectedDefault: 'octopus-coordinator' }, 4]]);
  assert.equal(c.getSnapshot().saved, 'octopus-coordinator');
  assert.equal(c.getSnapshot().presets[1]?.isDefault, true);
  assert.ok(notifications > 0); stop(); c.dispose();
});

test('rejects broken and unknown selections, preserves unknown defaults, and respects read-only settings', async () => {
  const f = fixture(); f.external('unknown'); const c = createPresetDefault(f.ctx); await tick();
  assert.equal(c.getSnapshot().presets.some(p => p.isDefault), false);
  await c.select('unknown'); await c.select('broken'); assert.equal(f.writes.length, 0);
  f.readOnly(); f.emit(); await tick(); assert.equal(c.getSnapshot().writable, false);
  await c.select('standard'); assert.equal(f.writes.length, 0); c.dispose();
});

test('conflict and refused saves are reported after refreshing actual state', async () => {
  const f = fixture(); const c = createPresetDefault(f.ctx); await tick();
  f.external('broken'); await c.select('octopus-coordinator');
  assert.equal(c.getSnapshot().error, 'revision conflict');
  assert.equal(c.getSnapshot().presets[2]?.isDefault, true);
  f.fail('denied'); await c.select('standard'); assert.equal(c.getSnapshot().error, 'denied'); c.dispose();
});

test('disconnect and stale responses cannot make the controller writable', async () => {
  const f = fixture(); const c = createPresetDefault(f.ctx); await tick();
  const delayed = Promise.withResolvers<{ ok: true; value: { presets: { id: string; isDefault: boolean }[] } }>();
  f.setList(() => delayed.promise); c.refresh(); f.connect(false);
  delayed.resolve({ ok: true, value: { presets: [{ id: 'stale', isDefault: true }] } }); await tick();
  assert.equal(c.getSnapshot().status, 'unavailable'); assert.equal(c.getSnapshot().writable, false);
  await c.select('standard'); assert.equal(f.writes.length, 0); c.dispose();
});

test('missing optional services and disposal are safe', async () => {
  const ctx = { on: () => () => {}, inject: () => ({ dispose() {} }) } as unknown as Context;
  const c = createPresetDefault(ctx); assert.equal(c.getSnapshot().status, 'unavailable');
  c.refresh(); await c.select('standard'); c.dispose(); c.dispose();
});

test('overlapping selections do not start a second write and acceptance requires readback', async () => {
  const f = fixture(); const c = createPresetDefault(f.ctx); await tick();
  const response = Promise.withResolvers<{ ok: true; value: {} }>();
  const remote = (f.ctx as unknown as { remote: { settings: { update: (...args: unknown[]) => Promise<{ ok: true; value: {} }> } } }).remote;
  let calls = 0;
  remote.settings.update = () => { calls++; return response.promise; };
  const first = c.select('octopus-coordinator');
  await c.select('standard'); assert.equal(calls, 1);
  response.resolve({ ok: true, value: {} }); await first;
  assert.equal(c.getSnapshot().unconfirmed, true);
  assert.equal(c.getSnapshot().saved, undefined); c.dispose();
});

test('settings invalidation and reconnect refresh the observed default', async () => {
  const f = fixture(); const c = createPresetDefault(f.ctx); await tick();
  f.external('octopus-coordinator'); f.emit('other'); await tick();
  assert.equal(c.getSnapshot().presets[0]?.isDefault, true);
  f.emit(); await tick(); assert.equal(c.getSnapshot().presets[1]?.isDefault, true);
  f.connect(false); assert.equal(c.getSnapshot().writable, false);
  f.external('standard'); f.connect(true); f.reset(); await tick();
  assert.equal(c.getSnapshot().presets[0]?.isDefault, true);
  assert.equal(c.getSnapshot().writable, true); c.dispose();
});
