import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { BenchmarkStore } from '../src/adapter/dsh/benchmark-store.ts';

// Reproduce field shapes seen in the upstream submissions without bundling runs, logs or tasks.
test('a valid unversioned filename survives a null model in an adjacent Terminal-Bench submission', async () => {
  const parent = await realpath(tmpdir());
  const cache = await mkdtemp(join(parent, 'octopus-ingest-test-'));
  const prefix = 'leaderboard/submissions/';
  const valid = prefix + '2026-11-10-example.json';
  const emptyModel = prefix + '2026-11-12-4-1-0-regrade.json';
  const prior = prefix + '2026-09-12-other-version.json';
  const sha = 'd67599388f60e132642ea8b428f31a2f7e3268cc';
  const tree = {sha, truncated:false, tree:[valid,emptyModel,prior].map(path => ({path,type:'blob'}))};
  const record = (model:string|null, leaderboard = '4-1-0') => ({leaderboard,
    source_filter:{agent:'antigravity-cli',agent_version:'1.5.7',model_name:model,reasoning_effort:'high'},
    metadata:{date:'2026-10-28'},metrics:{accuracy:64.55,accuracy_ci95_half_width:3.2,n_trials:330,total_cost_usd:1358.25}});
  const fake: typeof fetch = async input => {
    const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (u.hostname === 'api.github.com' && u.pathname.includes('/git/trees/')) return Response.json(tree);
    if (u.hostname === 'api.github.com' && u.pathname.includes('/commits/')) return Response.json({sha});
    if (u.pathname.endsWith(valid)) return Response.json(record('gemini/gemini-4-carbon'));
    if (u.pathname.endsWith(emptyModel)) return Response.json(record(null));
    if (u.pathname.endsWith(prior)) return Response.json(record('gemini/not-current','4-0-0'));
    throw Error('Unexpected request to ' + u.href);
  };
  try {
    const snapshot = await new BenchmarkStore(cache, fake).refresh('terminal');
    assert.equal(snapshot.terminal.error, undefined);
    assert.equal(snapshot.terminal.rows.length, 1);
    const row = snapshot.terminal.rows[0]!;
    assert.deepEqual([row.agent,row.model,row.effort,row.score,row.samples],['agy','gemini-4-carbon','high',64.55,330]);
    const cold = new BenchmarkStore(cache, async () => { throw Error('offline'); });
    assert.deepEqual((await cold.snapshot()).terminal.rows,snapshot.terminal.rows);
  } finally {
    assert.equal(await realpath(cache),cache);
    assert.equal(dirname(cache),parent);
    await rm(cache,{recursive:true});
  }
});
