import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseAgyJsonOutput, parseCodexExecJsonl, runLocalAgentTask, type LocalAgentExecutionRequest } from '../src/adapter/dsh/local-agent-executor.ts';

// POSIX shebang fixtures exercise the real pipe/spawn/signal path without a CLI installation.
const posix = { skip: process.platform === 'win32' ? 'POSIX executable fixture' : false };
function mock(t: TestContext, agent: 'codex' | 'agy', program: string): LocalAgentExecutionRequest {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-exec-result-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const command = join(cwd, 'mock-cli');
  writeFileSync(command, `#!/usr/bin/env node\nconst emit = obj => process.stdout.write(JSON.stringify(obj)+'\\n');\n${program}`, { mode: 0o700 });
  return { command, agent, cwd, cliModel: 'mock', allowWrite: false, prompt: 'inspect', timeoutMs: 15_000, signal: new AbortController().signal };
}

test('Codex complete JSONL message survives fragmented frames and multi-megabyte subsequent tool output', posix, async t => {
  const request = mock(t, 'codex', `
    emit({type:'thread.started',thread_id:'new-thread'});
    emit({type:'item.completed',item:{type:'agent_message',text:'earlier draft'}});
    emit({type:'item.completed',item:{type:'agent_message',text:'🧭'.repeat(1200000)+' END \\r\\n'}});
    emit({type:'item.completed',item:{type:'command_execution',aggregated_output:'log'.repeat(800000)}});
    emit({type:'turn.completed',usage:{output_tokens:8}});
  `);
  let previewLength = 0;
  request.onEvent = e => {
    if (e.transcript?.kind === 'message') previewLength = Math.max(previewLength, e.transcript.text.length);
  };
  const result = await runLocalAgentTask(request);
  assert.equal(result.response, '🧭'.repeat(1_200_000) + ' END \r\n');
  assert.ok(previewLength > 0 && previewLength < 17_000);
  assert.equal(result.threadId, 'new-thread');
  assert.deepEqual(result.usage, { output_tokens: 8 });
});

test('AGY empty result falls back only to untruncated assistant deltas, even alongside thought and tool events', posix, async t => {
  const request = mock(t, 'agy', `
    emit({event:'init',conversation_id:'c'});
    for (let i=0;i<35;i++) emit({event:'step_update',step_update:{step_type:'agent_response',step_index:1,state:'ACTIVE',thinking_delta:'hidden',text_delta:'x'.repeat(70000)}});
    emit({event:'step_update',step_update:{step_type:'agent_response',step_index:1,state:'DONE',text_delta:' ends 🦚 \\n'}});
    emit({event:'step_update',step_update:{step_type:'tool',text_delta:'secret-log'}});
    emit({event:'result',result:{status:'SUCCESS',response:'  ',usage:{n:1}}});
  `);
  const result = await runLocalAgentTask(request);
  assert.equal(result.response, 'x'.repeat(2_450_000) + ' ends 🦚 \n');
  assert.equal(result.threadId, 'c');
  assert.deepEqual(result.usage, { n: 1 });
});

test('AGY explicit result wins over draft and is read through EOF without a final newline', posix, async t => {
  const request = mock(t, 'agy', `
    emit({event:'step_update',step_update:{step_type:'agent_response',state:'DONE',text_delta:'ignore draft'}});
    process.stdout.write(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'  '+ 'f'.repeat(3100000)+'\\r\\n'}}));
  `);
  assert.equal((await runLocalAgentTask(request)).response, '  ' + 'f'.repeat(3_100_000) + '\r\n');
});

test('no fallback from banners, tool output, incomplete updates, or a malformed later answer', posix, async t => {
  const onlyLogs = mock(t, 'codex', `
    console.log('Starting CLI...');
    emit({type:'item.completed',item:{type:'command_execution',aggregated_output:'not an answer'}});
    emit({type:'item.updated',item:{type:'agent_message',text:'partial'}});
  `);
  await assert.rejects(runLocalAgentTask(onlyLogs), /without a text response/);
  const malformed = mock(t, 'codex', `
    emit({type:'item.completed',item:{type:'agent_message',text:'earlier draft'}});
    process.stdout.write('{"type":"item.completed",');
  `);
  await assert.rejects(runLocalAgentTask(malformed), /Malformed.*no partial result/i);
  const invalidUtf8 = mock(t, 'codex', `
    process.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"');
    process.stdout.write(Buffer.from([0xff])); process.stdout.write('"}}');
  `);
  await assert.rejects(runLocalAgentTask(invalidUtf8), /Invalid UTF-8.*no partial result/i);
});

test('over-limit response or protocol frame fails explicitly instead of yielding an older answer', posix, async t => {
  const request = mock(t, 'agy', `
    for (let i=0;i<9;i++) emit({event:'step_update',step_update:{step_type:'agent_response',state:'DONE',text_delta:'x'.repeat(1024*1024)}});
    emit({event:'result',result:{status:'SUCCESS',response:''}});
  `);
  await assert.rejects(runLocalAgentTask(request), /response exceeds.*no partial/i);
  const frame = mock(t, 'codex', `
    emit({type:'item.completed',item:{type:'agent_message',text:'old'}});
    process.stdout.write('x'.repeat(17*1024*1024));
  `);
  await assert.rejects(runLocalAgentTask(frame), /protocol line exceeds/i);
});

const slowStop = `
  const fs = require('node:fs');
  fs.writeFileSync('pid', String(process.pid));
  process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync('closed', 'done'); process.exit(0); }, 100));
  emit({type:'turn.started'});
  setInterval(() => {}, 1000);
`;

for (const mode of ['abort', 'timeout'] as const) {
  test(`${mode} waits until the mock CLI actually closes before handing back the run`, posix, async t => {
    const request = mock(t, 'codex', slowStop);
    const ac = new AbortController();
    request.signal = ac.signal;
    if (mode === 'abort') request.onEvent = () => ac.abort();
    else request.timeoutMs = 1000;
    await assert.rejects(runLocalAgentTask(request), mode === 'abort' ? /cancelled/ : /timed out/);
    assert.equal(readFileSync(join(request.cwd, 'closed'), 'utf8'), 'done');
    const pid = Number(readFileSync(join(request.cwd, 'pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}

test('SIGTERM-resistant child is force-stopped before cancellation completes', posix, async t => {
  const request = mock(t, 'codex', `
    require('node:fs').writeFileSync('pid', String(process.pid));
    process.on('SIGTERM', () => {});
    emit({type:'turn.started'}); setInterval(() => {}, 1000);
  `);
  const ac = new AbortController();
  request.signal = ac.signal;
  request.onEvent = () => ac.abort();
  await assert.rejects(runLocalAgentTask(request), /cancelled/);
  const pid = Number(readFileSync(join(request.cwd, 'pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('protocol helper compatibility and structured failures', () => {
  assert.deepEqual(parseAgyJsonOutput('banner\n{"status":"SUCCESS","conversation_id":"t","response":"yes\\n"}'), { response: 'yes', threadId: 't' });
  const d = JSON.stringify({ event: 'step_update', step_update: { state: 'DONE', step_type: 'agent_response', text_delta: 'text' } });
  assert.deepEqual(parseAgyJsonOutput(d + '\n{"event":"result","result":{"status":"SUCCESS","response":""}}'), { response: 'text' });
  assert.equal(parseCodexExecJsonl('{"type":"turn.failed","error":{"message":"oops"}}').error, 'oops');
  assert.match(parseCodexExecJsonl('{"type":"turn.failed","error":{"message":""}}').error!, /failed/);
  assert.equal(parseAgyJsonOutput('{"event":"result","result":{"status":"ERROR"}}').error, 'AGY exited with status ERROR');
});
