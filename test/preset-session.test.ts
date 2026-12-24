import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import type { Context } from '@deepseek-ai/cordis';
import { createPresetSession } from '../src/ui/preset-session.ts';
import { COORDINATOR_PRESET as coordinator } from '../src/core/coordinator.ts';

function fixture() {
  const row = { id: 'one', blank: true, running: false, retainedBy: { mainView: 1 },
    projectionValues: { agentPreset: 'standard' } as { agentPreset?: string; agentPresetSelectable?: boolean } };
  const rows = { one: row, two: { ...row, id: 'two', retainedBy: { mainView: 0 } } };
  let binding = {};
  const selects: string[][] = [];
  const starts: unknown[] = [];
  const workspaces = [{ workspaceId: 'project', sessionIds: ['one', 'two'] }];
  const listeners = new Set<() => void>();
  const stops: Array<() => void> = [];
  const select = Promise.withResolvers<{ ok: true; value: string } | { ok: false; error: { code: string } }>();
  const composed = Promise.withResolvers<{ ok: true; value: string }>();
  const ctx = {
    sessions: { binding: () => binding, list: {
      getSnapshot: () => ({ byId: rows, phase: 'ready' }),
      subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
    } },
    remote: { agentPresets: {
      composed: () => composed.promise,
      select(session: string, id: string) { selects.push([session, id]); return select.promise; },
    } },
    uiWorkspace: { startSession(...args: unknown[]) { starts.push(args); } },
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: workspaces }) } },
    inject(keys: string[], bind: (child: unknown) => void) {
      assert.ok(
        JSON.stringify(keys) === JSON.stringify(['sessions', 'remote:agentPresets'])
        || JSON.stringify(keys) === JSON.stringify(['uiWorkspace', 'workspaces']),
        `Unexpected inject keys: ${JSON.stringify(keys)}`,
      );
      bind(ctx);
    },
    on: () => () => {},
    effect(start: () => () => void) { stops.push(start()); },
  };
  const store = createPresetSession(ctx as unknown as Context);
  stops.push(store.subscribe(() => {}));
  return { store, row, rows, selects, starts, select, composed, workspaces,
    emit() { listeners.forEach(fn => fn()); },
    rebind() { binding = {}; },
    dispose() { stops.reverse().forEach(stop => stop()); assert.equal(listeners.size, 0); },
  };
}

test('only the same bound, blank main session is eligible, even when a legacy session is selectable', async () => {
  const f = fixture();
  const seat = f.store.getSnapshot().seat!;
  f.rebind();
  await f.store.switchBlank(seat, coordinator);
  assert.equal(f.store.getSnapshot().error, 'changed');
  const rebound = f.store.getSnapshot().seat!;
  f.row.blank = false;
  f.row.projectionValues.agentPresetSelectable = true;
  await f.store.switchBlank(rebound, coordinator);
  assert.equal(f.store.getSnapshot().seat?.blank, false);
  f.row.blank = true; f.row.running = true; f.emit();
  await f.store.switchBlank(rebound, coordinator);
  f.row.running = false; f.rows.two.retainedBy.mainView = 1; f.emit();
  assert.equal(f.store.getSnapshot().seat, undefined);
  await f.store.switchBlank(rebound, coordinator);
  assert.deepEqual(f.selects, []);
  f.dispose();
});

test('a late composed response cannot replace a newer selection or another session', async () => {
  const f = fixture();
  delete f.row.projectionValues.agentPreset; f.emit();
  assert.equal(f.store.getSnapshot().seat?.preset, undefined);
  f.row.projectionValues.agentPreset = 'other'; f.emit();
  f.composed.resolve({ ok: true, value: 'standard' }); await tick();
  assert.equal(f.store.getSnapshot().seat?.preset, 'other');
  const seat = f.store.getSnapshot().seat!;
  const switched = f.store.switchBlank(seat, coordinator);
  await f.store.switchBlank(seat, 'standard');
  assert.deepEqual(f.selects, [['one', coordinator]]);
  f.row.retainedBy.mainView = 0; f.rows.two.retainedBy.mainView = 1; f.emit();
  f.select.resolve({ ok: true, value: coordinator }); await switched;
  assert.equal(f.store.getSnapshot().seat?.id, 'two');
  assert.equal(f.store.getSnapshot().seat?.preset, 'other');
  f.dispose();
});

test('a host lock stops switching and native navigation keeps drafts', async () => {
  const f = fixture();
  delete f.row.projectionValues.agentPreset; f.emit();
  f.composed.resolve({ ok: true, value: 'standard' }); await tick();
  const seat = f.store.getSnapshot().seat!;
  assert.equal(seat.preset, 'standard');
  f.select.resolve({ ok: false, error: { code: 'agent-preset/locked' } });
  await f.store.switchBlank(seat, coordinator);
  assert.equal(f.store.getSnapshot().seat?.blank, false);
  assert.equal(f.store.getSnapshot().seat?.preset, 'standard');
  f.emit();
  await f.store.switchBlank(seat, coordinator);
  assert.equal(f.store.getSnapshot().seat?.blank, false);
  assert.equal(f.selects.length, 1);
  assert.equal(f.store.start('custom'), false);
  assert.equal(f.store.start(coordinator), true);
  assert.deepEqual(f.starts, [['project', { agentPreset: coordinator, clearPreviousDraft: false }]]);
  f.dispose();
});

test('an unavailable or unrelated workspace never opens another project or clears the active view', () => {
  const f = fixture();
  f.workspaces[0]!.sessionIds = ['unrelated'];
  assert.equal(f.store.start(coordinator), false);
  f.workspaces.length = 0;
  assert.equal(f.store.start('standard'), false);
  assert.equal(f.store.getSnapshot().error, 'workspace');
  assert.deepEqual(f.starts, []);
  f.dispose();
});
