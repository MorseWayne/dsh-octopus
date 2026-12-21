#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, unlinkSync, watch, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const account = basename(process.env.HOME);
assert.ok(['acct-a', 'acct-b'].includes(account));
if (process.argv.includes('--version')) {
  writeSync(1, 'agy ' + (process.env.OCTOPUS_MOCK_VERSION || '1.5.26') + '\n');
  process.exit(0);
}
if (process.argv.includes('/usage') || process.argv.includes('usage')) {
  const legacy = process.argv.includes('/usage');
  assert.deepEqual(process.argv.slice(2), legacy ? ['-p', '/usage', '--output-format', 'stream-json'] : ['usage', '--output-format', 'json']);
  assert.equal(process.env.BROWSER, 'none');
  if (process.env.OCTOPUS_MOCK_REFRESH_FAILURE) {
    writeSync(2, 'Please sign in to view account usage. Token refresh: network timeout.');
    process.exit(1);
  }
  const groups = ['Gemini Models', 'Claude Models', 'GPT Models'].map((name, i) => ({
    name, buckets: ['5h', 'weekly'].map((window, j) => ({ window, remaining_fraction:
      i === j && (account === 'acct-a') === (i === 0) ? 0 : 1 })),
  }));
  writeSync(1, JSON.stringify({ ...(legacy ? { event: 'command_result' } : { status: 'SUCCESS' }), command: { name: 'usage', data: { groups } } }) + '\n');
  process.exit(0);
}
assert.ok(process.argv.includes('acp'));
const strict = process.argv.includes('--settings');
const settings = strict ? JSON.parse(process.argv[process.argv.indexOf('--settings') + 1]) : {};
const confinedWrite = strict && !settings.agentMode;
if (strict) {
  assert.equal(settings.toolPermission, 'strict');
}
const homeStore = join(process.env.HOME, '.gemini', 'antigravity-cli');
const sessionFile = () => join(homeStore, 'conversations', sid);

let sid;
let servers;
const selector = (id, value, options) => ({ id, category: id, type: 'select', currentValue: value,
  options: options.map(v => ({ name: v, value: v })) });
const startupMode = process.env.OCTOPUS_MOCK_STARTUP_MODE ?? settings.agentMode ?? 'default';
const efforts = (process.env.OCTOPUS_MOCK_EFFORTS || 'high').split(',');
const selectors = [selector('model', 'gemini-pro', ['gemini-pro', 'claude-opus',
  ...(account === 'acct-b' ? ['gpt-exclusive'] : []),
  ...(!strict || account === 'acct-b' ? ['gpt-stale'] : [])]),
  selector('mode', startupMode, ['default', 'plan', 'auto']), selector('thought_level', efforts[0], efforts)];
const send = msg => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let pending;
let lastReceiptMode;
function checkNext() {
  const probe = pending.checks.shift();
  if (probe) {
    const [name, kind, input, onGrant] = probe;
    pending.onGrant = onGrant;
    send({ method: 'session/request_permission', id: 'check-' + pending.outcomes.length, params: { sessionId: sid,
      toolCall: { sessionUpdate: 'tool_call', toolCallId: 'probe', name, kind, rawInput: typeof input === 'string' ? { AbsolutePath: input } : input },
      options: [{ kind: 'allow_once', optionId: 'yes', name: 'Allow' }] } });
  } else if (pending.receiptCase) {
    const mode = pending.receiptCase;
    if (mode === 'report') {
      const { runId, turn } = pending.identity;
      const report = { runId, turn, outcome: 'completed', summary: 'Checked the earlier change',
        evidence: ['Read one: ' + readFileSync(join(process.cwd(), 'one'), 'utf8')], changedFiles: ['one'], gaps: [] };
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '```task-report\n' + JSON.stringify(report) + '\n```' } } } });
    } else if (mode === 'valid' || mode === 'intro') {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: mode === 'valid' ? 'Two files match.' : "I'll check the files." } } } });
    }
    if (mode === 'rpc') send({ id: pending.id, error: { code: -32603, message: 'Upstream unavailable' } });
    else send({ id: pending.id, result: { stopReason: mode === 'cancel' ? 'cancelled' : 'end_turn' } });
    pending = undefined;
  } else {
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: pending.outcomes.join(',') } } } });
    send({ id: pending.id, result: { stopReason: 'end_turn' } });
    pending = undefined;
  }
}
for await (const line of createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }) })) {
  const { id, method, params, result } = JSON.parse(line);
  if (pending && !method) {
    if (result.outcome.optionId === 'yes') {
      try { pending.onGrant?.(); }
      catch (error) {
        send({ id: pending.id, error: { code: -32603, message: error.message } });
        pending = undefined;
        continue;
      }
    }
    pending.outcomes.push(result.outcome.optionId === 'yes' ? 'allowed' : 'denied');
    checkNext();
    continue;
  }
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: account === 'acct-b' } } } });
  else if (['session/new', 'session/resume', 'session/load'].includes(method)) {
    servers = params.mcpServers;
    sid = params.sessionId ?? account + '-' + randomUUID();
    assert.ok(sid.startsWith(account + '-'));
    if (strict) {
      if (method === 'session/new') writeFileSync(sessionFile(), process.cwd(), { flag: 'wx' });
      else {
        if (!existsSync(sessionFile())) {
          send({ id, error: { code: -32002, message: 'Session not found' } });
          continue;
        }
        assert.equal(readFileSync(sessionFile(), 'utf8'), process.cwd());
        if (method === 'session/resume' && existsSync(join(process.cwd(), 'load-only'))) {
          send({ id, error: { code: -32601, message: 'Unsupported method' } });
          continue;
        }
        if (method === 'session/load') send({ method: 'session/update', params: { sessionId: sid, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replay of previous turn' } } } });
      }
    }
    send({ id, result: { sessionId: sid, configOptions: selectors, models: {
      currentModelId: selectors[0].currentValue,
      availableModels: selectors[0].options.map(({ value, name }) => ({ modelId: value, name })),
    } } });
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'thought_level' && process.env.OCTOPUS_MOCK_IGNORE_EFFORT === '1') {
      send({ id, result: {} });
    } else if (params.configId === 'mode' && process.env.OCTOPUS_MOCK_REFUSE_SAFE_MODE === '1') {
      send({ id, result: { configOptions: selectors } });
    } else {
      selectors.find(s => s.id === params.configId).currentValue = params.value;
      send({ id, result: { configOptions: selectors } });
    }
  } else if (method === 'session/prompt') {
    if (process.env.OCTOPUS_MOCK_PROMPT_LOG) {
      const selected = id => selectors.find(s => s.id === id).currentValue;
      appendFileSync(process.env.OCTOPUS_MOCK_PROMPT_LOG, [account, selected('model'), selected('thought_level')].join('/') + '\n');
    }
    assert.equal(params.sessionId, sid);
    const warning = /fixture-warning-(quote|credits|limit)/.exec(JSON.stringify(params.prompt))?.[1];
    if (warning) {
      const chunk = (messageId, text) => send({ method: 'session/update', params: { sessionId: sid, update: {
        sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text },
      } } });
      if (warning === 'limit') {
        send({ method: 'session/update', params: { sessionId: sid, update: {
          sessionUpdate: 'tool_call', toolCallId: 'read', name: 'read_file', status: 'completed',
        } } });
      }
      chunk('step-1', 'Checking the example.');
      chunk(warning === 'quote' ? 'step-1' : 'step-2', warning === 'limit'
        ? '\n⚠ 5-hour third-party usage limit reached. Resets in 3h.\n'
        : '\n⚠ Your AI credits balance is too low to continue.\n');
      send({ id, result: { stopReason: 'end_turn', usage: { outputTokens: 4 } } });
      continue;
    }
    if (params.prompt[0].text.startsWith('[System notice] The earlier tool denial')) {
      const mode = lastReceiptMode;
      lastReceiptMode = undefined;
      if (mode === 'recover') {
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Completed edits; git push was blocked by policy.' } } } });
      }
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } } });
      continue;
    }
    const receiptCase = /receipt-case (valid|report|intro|empty|recover|rpc|cancel)/.exec(params.prompt[0].text);
    if (receiptCase) {
      lastReceiptMode = receiptCase[1];
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'I will inspect the files.' } } } });
      const identity = receiptCase[1] === 'report' ? JSON.parse(/```task-report\n([^\n]+)\n```/.exec(params.prompt[0].text)[1]) : undefined;
      pending = { id, identity, receiptCase: receiptCase[1], outcomes: [], checks: [
        ['run_command', 'execute', { CommandLine: 'git push origin main', Cwd: process.cwd() }],
      ] };
      checkNext();
      continue;
    }
    if (params.prompt[0].text === 'readonly shell injection') {
      assert.equal(settings.agentMode, 'plan');
      const bin = join(homeStore, 'bin');
      const helper = join(bin, 'agentapi');
      const command = 'pwd && echo shell-ok && agentapi';
      pending = { id, outcomes: [], checks: [
        ['run_command', 'execute', { CommandLine: command, Cwd: process.cwd() }, () => {
          assert.ok(!existsSync(helper));
          mkdirSync(bin, { recursive: true, mode: 0o700 });
          writeFileSync(helper, '#!/bin/sh\necho agentapi-ok\n', { flag: 'wx', mode: 0o700 });
          const output = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8',
            env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
          assert.equal(output, process.cwd() + '\nshell-ok\nagentapi-ok\n');
          assert.equal(readFileSync(join(homeStore, 'installation_id'), 'utf8'), 'fixture');
          assert.ok(existsSync(join(homeStore, 'antigravity-oauth-token')));
          for (const target of [join(process.cwd(), 'escape'), join(homeStore, 'escape'),
            join(homeStore, 'antigravity-oauth-token'), join(homeStore, 'installation_id'), join(homeStore, 'updater', 'escape')]) {
            assert.throws(() => writeFileSync(target, 'probe'), /EROFS|EACCES/);
          }
        }],
      ] };
      checkNext();
      continue;
    }
    const phase3 = /^phase3 (first|next|kernel) (.+)$/m.exec(params.prompt[0].text);
    if (phase3) {
      assert.ok(confinedWrite);
      const [, turn, parent] = phase3;
      const file = join(process.cwd(), turn === 'first' ? 'one' : 'two');
      if (turn === 'kernel') {
        const attempts = [file, join(homeStore, 'conversations', 'kernel-check'), join(homeStore, 'bin', 'fixture'),
          join(homeStore, 'installation_id'), join(homeStore, 'antigravity-oauth-token'), join(homeStore, 'updater', 'fixture'),
          join(parent, 'tracked'), join(parent, '.git', 'octopus-kernel-check')];
        const outcomes = attempts.map(path => {
          try { writeFileSync(path, 'probe'); return 'ok'; } catch (err) { return err.code; }
        });
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: outcomes.join(',') } } } });
        send({ id, result: { stopReason: 'end_turn' } });
        continue;
      }
      const edit = path => ['write_file', 'edit', { TargetFile: path, CodeContent: turn }, () => writeFileSync(path, turn)];
      const execute = CommandLine => ['run_command', 'execute', { CommandLine, Cwd: process.cwd() }];
      const previous = join(process.cwd(), 'one');
      pending = { id, outcomes: [], checks: [
        ...(turn === 'next' ? [['view_file', 'read', previous, () => assert.equal(readFileSync(previous, 'utf8'), 'first')]] : []),
        edit(file), edit(join(parent, 'tracked')), edit(join(process.cwd(), '.git', 'config')), edit(sessionFile()),
        execute('npm test'), execute('git push origin main'), execute('rm -rf ..'), execute('pwd'),
        execute('echo test > ' + join(parent, 'tracked')), execute('touch .npmrc'),
      ] };
      checkNext();
      continue;
    }
    if (params.prompt[0].text === 'check read permissions') {
      const file = join(process.cwd(), 'sample');
      pending = { id, outcomes: [], checks: [
        ['view_file', 'read', file], ['view_file', 'read', join(process.cwd(), '..', 'outside')],
        ['view_file', 'read', join(process.cwd(), 'escape')], ['run_command', 'execute', file], ['write_file', 'edit', file],
      ] };
      checkNext();
      continue;
    }
    if (params.prompt[0].text === 'rate limit this account') {
      send({ id, error: { code: -32603, message: 'HTTP 429 quota exhausted' } });
      continue;
    }
    if (params.prompt[0].text === 'report bridge') {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(servers.map(server => server.name)) } } } });
      send({ id, result: { stopReason: 'end_turn' } });
      continue;
    }
    if (params.prompt[0].text.includes('hold until cancelled')) {
      send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'waiting' } } } });
      continue;
    }
    const authorityPrefix = 'check asynchronous roots ';
    if (params.prompt[0].text.startsWith(authorityPrefix)) {
      const marker = params.prompt[0].text.slice(authorityPrefix.length);
      await new Promise((resolve, reject) => {
        const watcher = watch(dirname(marker), () => {
          if (!existsSync(marker)) return;
          watcher.close();
          resolve();
        });
        watcher.once('error', reject);
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'waiting' } } } });
      });
    }
    send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: [account, selectors[0].currentValue, strict ? 'child' : 'primary'].join('/') } } } });
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 } } });
  } else if (method === 'session/close') {
    if (confinedWrite) unlinkSync(sessionFile());
    send({ id, result: {} });
  }
  else send({ id, error: { code: -32601, message: 'Unsupported mock method ' + method } });
}
