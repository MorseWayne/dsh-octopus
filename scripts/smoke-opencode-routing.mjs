// Opt-in checkout test: native DSH tool -> real local OpenCode -> native result/resume.
// No running DSH profile is needed. Never runs as part of the ordinary unit suite.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

if (process.argv.length !== 3 || !['--probe', '--live'].includes(process.argv[2])) {
  console.log('Usage: node --experimental-strip-types scripts/smoke-opencode-routing.mjs --probe | --live');
  console.log('--probe checks the real native tool registration and catalog and sends no model prompt.');
  console.log('--live uses two real model turns, a synthetic temporary project, and opencode/deepseek-v4.1-flash-free.');
  process.exit(process.argv.includes('--help') ? 0 : 2);
}

const { NativeHarness, safeRouting } = await import('../test/helpers.ts');
const { createDefaultLocalAgentsConfig, createDefaultHostCapabilitiesConfig } = await import('../src/core/local-agents.ts');
const model = 'opencode/deepseek-v4.1-flash-free';
const routing = safeRouting();
routing.localAgents = {
  ...createDefaultLocalAgentsConfig(), priority: 'local-first', timeoutSeconds: 80,
  agents: {
    codex: { enabled: false, command: '/nonexistent/octopus-smoke-codex' },
    agy: { enabled: false, command: '/nonexistent/octopus-smoke-agy' },
    opencode: { enabled: true },
  },
  hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false },
};

const h = await NativeHarness.create({ routing });
try {
  // Keep the agent's projection away from native harness state and from this checkout.
  const cwd = join(h.directory, 'synthetic-project');
  await mkdir(cwd, { mode: 0o700 });
  const path = join(cwd, 'README.md');
  const fixture = 'FILE-' + randomUUID();
  const memory = 'TURN-' + randomUUID();
  await writeFile(path, `${fixture}\n`);
  const agent = await h.lead();
  const definition = h.ctx.tools.get('local_agent_delegate', agent);
  assert.ok(definition?.parameters.properties.agent.enum.includes('opencode'), 'executor is absent from native tool schema');
  const status = await h.tool(agent, 'local_agent_status', { refresh: true });
  const open = status.agents.find(({ id }) => id === 'opencode');
  assert.ok(open?.enabled && open.available, open?.error || 'OpenCode not available');
  assert.ok(open.models.some(({ id }) => id === model), `free test model not advertised: ${model}`);
  console.log(`Native tool registered; available models: ${open.models.length}; probe advertised the exact selected model.`);
  const base = { agent: 'opencode', category: 'scout', model, description: 'OpenCode read-only smoke',
    constraints: { requiresStrictReadOnly: true }, run_in_background: false };
  if (process.argv[2] === '--live') {
    const first = await h.tool(agent, 'local_agent_delegate', { ...base, cwd, worktree: false,
      prompt: `Read README.md with a read tool and reply with its exact content. Remember ${memory} for my next turn; do not store it in a file.` });
    assert.equal(first.status, 'completed');
    assert.equal(first.evidence?.writeBoundary, 'read-only');
    assert.ok(first.evidence?.threadId, 'missing native thread identity');
    assert.ok(first.response?.includes(fixture), 'the answer lacked the value that was present only in the temporary repository');
    const second = await h.tool(agent, 'local_agent_delegate', { ...base, resume_run_id: first.runId,
      prompt: 'Without tools, give the exact TURN- word I asked you to remember in the preceding turn.' });
    assert.equal(second.status, 'completed');
    assert.equal(second.evidence?.continuationMode, 'resumed_thread');
    assert.equal(second.evidence?.threadId, first.evidence.threadId);
    assert.ok(second.response?.includes(memory), 'the resumed answer lacked the random word');
    assert.equal(await readFile(path, 'utf8'), `${fixture}\n`);
    console.log('PASS: native delegation read the fixture; native continuation kept the thread, recalled the nonce, and left the fixture unchanged.');
  }
} finally {
  await h.close();
}
