import assert from 'node:assert/strict';
import test from 'node:test';
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local';
import { NativeHarness } from './helpers.ts';

// Probe the official single-turn contract without registering a second producer
// or a completion controller in the production plugin.
test('DSH jobs require a controller and own cancellation, activity and result delivery', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  h.fibers.push(await ctx.plugin(LocalJobRegistry));
  const owner = await h.lead(), other = await h.lead();
  const done = Promise.withResolvers<{ status: 'killed' }>();
  let launches = 0, cancels = 0;
  const spec = {
    owner: owner.id, label: 'read-only fixture', kind: 'review', attached: true,
    run() {
      launches++;
      return { done: done.promise, cancel() { cancels++; done.resolve({ status: 'killed' }); } };
    },
  };
  assert.throws(() => ctx.jobs.start(spec), { code: 'JOB_CONTROLLER_UNAVAILABLE' });
  assert.equal(launches, 0);
  const release = ctx.jobs.attachController('fixture');
  const id = ctx.jobs.start(spec);
  ctx.jobs.detach(id, owner.id);
  assert.equal(launches, 1);
  assert.throws(() => ctx.jobs.get(id, other.id));
  const active = await ctx.waterfall('workspace/session-activity', { sessionId: owner.id }, async () => []);
  assert.equal(active.filter(item => item.kind === 'job').length, 1);
  await ctx.parallel('workspace/session-stop', { sessionIds: [other.id] });
  assert.equal(cancels, 0);
  const waiting = ctx.jobs.wait(id, 1000, owner.id);
  await ctx.parallel('workspace/session-stop', { sessionIds: [owner.id] });
  assert.equal((await waiting).status, 'killed');
  assert.equal(cancels, 1);
  await h.handles[0]!.dispose();
  assert.equal(ctx.jobs.list().length, 0);
  release();
});
