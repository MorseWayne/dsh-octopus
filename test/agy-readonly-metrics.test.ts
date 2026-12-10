import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readMetrics } from '../scripts/agy-readonly-metrics.mjs';
import { agyTranscript } from '../src/adapter/dsh/local-agent-acp.ts';

test('AGY metrics count native execute frames, not commentary that looks like shell', () => {
  let attempted = false;
  const t = agyTranscript({ onEvent: event => { attempted ||= event.agyTerminalRequested === true; } });
  t.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'run_command' } });
  t.update({ sessionUpdate: 'tool_call', toolCallId: '1', name: 'view_file', rawInput: { AbsolutePath: '/example' } });
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'mcp-test', kind: 'execute', name: 'call_mcp_tool' });
  assert.equal(attempted, false);
  t.update({ sessionUpdate: 'tool_call', toolCallId: '2', title: 'Run run_command?' });
  assert.equal(attempted, true);
});

test('offline metrics skip legacy turns, separate unknown versions and reveal no content', async ctx => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-metrics-'));
  ctx.after(() => rm(dir, { recursive: true, force: true }));
  const runId = 'private-run', canonical = join(dir, createHash('sha256').update(runId).digest('hex'));
  await mkdir(canonical);
  const add = (turn: number, status: string, cliVersion?: string, observedTerminalRequest = false) =>
    writeFile(join(canonical, `${turn}.json`), JSON.stringify({ runId, turn, status, response: status === 'completed' ? 'private-message' : undefined,
      receipt: { delivery: status === 'completed' ? 'answer' : 'missing' },
      evidence: { writeBoundary: 'read-only', ...(cliVersion ? { agyReadOnlyProbe: { cliVersion, observedTerminalRequest } } : {}) } }));
  await Promise.all([add(1, 'completed', '1.2.3'), add(2, 'failed', '1.2.3', true), add(3, 'completed'), add(4, 'killed', 'private-version'),
    writeFile(join(canonical, '5.json'), '{}')]);
  assert.deepEqual(await readMetrics(dir), { versions: [
    { version: '1.2.3', turns: 2, observedTerminal: 1, delivered: 1, observedTerminalRate: 0.5, deliveryRate: 0.5 },
    { version: 'unknown', turns: 1, observedTerminal: 0, delivered: 0, observedTerminalRate: 0, deliveryRate: 0 },
  ], uninstrumentedOrOther: 1, unreadable: 1 });
});
