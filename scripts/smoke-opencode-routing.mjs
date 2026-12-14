// Offline denial check, CLI discovery, or an explicitly requested live continuation.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { NativeHarness, safeRouting } from '../test/helpers.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';

const mode = process.argv[2];
const modes = ['--probe', '--live', '--bridge-denial'];
const model = 'opencode/deepseek-v4.1-flash-free';
if (process.argv.length !== 3 || !modes.includes(mode)) {
  console.log('Usage: node scripts/smoke-opencode-routing.mjs ' + modes.join(' | '));
  console.log('--probe checks local registration, model discovery and the HTTP listing without a model prompt.');
  console.log('--live uses two real model turns and a synthetic temporary project.');
  console.log('--bridge-denial verifies rejection of legacy board access without launching OpenCode.');
  process.exit(process.argv.includes('--help') ? 0 : 2);
}

class SmokeFailure extends Error {}
function check(condition, message) {
  if (!condition) throw new SmokeFailure(message);
}

let stage = 'local host setup';
try {
  await run();
} catch (error) {
  console.error('FAIL [' + stage + '] ' + safeFailure(error));
  process.exitCode = 1;
}

async function run() {
  const routing = safeRouting();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  local.agents.codex.enabled = local.agents.agy.enabled = false;
  local.agents.opencode = { enabled: true, ...(mode === '--bridge-denial' && { command: '/nonexistent/octopus-smoke-opencode' }) };
  const host = await NativeHarness.create({routing});
  try {
    const cwd = join(host.directory, 'synthetic-project');
    await mkdir(cwd, { mode: 0o700 });
    const owner = await host.lead();
    const delegate = host.ctx.tools.get('local_agent_delegate', owner);
    check(delegate?.parameters.properties.agent.enum.includes('opencode'), 'OpenCode is absent from the native delegation schema');
    const args = { agent: 'opencode', category: 'scout', model, description: 'OpenCode read-only smoke',
      constraints: { requiresStrictReadOnly: true }, run_in_background: false };
    if (mode === '--bridge-denial') {
      await expectRefusal(nativeCall(host, owner, 'local_agent_delegate', {
        ...args, cwd, prompt: 'Read the board', constraints: { requiresMcpBridge: true },
      }), /opencode_denied/);
      console.log('PASS: retired board bridge refused before discovery.');
      return;
    }
    await probe(host, owner);
    if (mode === '--live') await witnessContinuation(host, owner, cwd, args);
  } finally { await host.close(); }
}

async function probe(host, owner, selectedModel = model) {
  stage = 'OpenCode sandbox probe';
  const status = await nativeCall(host, owner, 'local_agent_status', { refresh: true });
  const open = status.agents.find(({ id }) => id === 'opencode');
  check(open?.enabled && open.available, safeFailure(new Error(open?.error ?? '')));
  check(open.models.some(({ id }) => id === selectedModel), 'Anonymous model missing from the catalog: ' + selectedModel);
  const httpListed = open.manifest?.supportsMcpBridge?.includes('http');
  console.log(`Native delegate registered; OpenCode ${open.version ?? ''} catalog advertises ${selectedModel} (${open.models.length} models).`);
  // The production discovery adapter adds HTTP only after a separate sandbox observes initialize/tools/list.
  console.log(httpListed ? 'OpenCode sandbox probe completed HTTP initialize and tools/list [probe].'
    : 'OpenCode sandbox probe did not verify HTTP tools/list.');

}

// Use the same DSH batch pipeline and declaration snapshot as a model step. A
// direct definition.execute call would bypass native guards and omit toolStep.
async function nativeCall(host, owner, name, args) {
  const id = ToolCallId(randomUUID());
  const { results } = await host.ctx.tools.execute({ agent: owner, signal: host.signals.signal,
    toolStep: ToolStep.capture(host.ctx.tools, owner),
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
  });
  const outcome = results.find(item => item.callId === id)?.result;
  check(outcome, 'The native batch produced no matching result');
  if (outcome.isError) throw new Error(outcome.error?.message ?? 'Native tool refused');
  return outcome.value;
}

async function witnessContinuation(host, owner, cwd, args) {
  stage = 'OpenCode file and continuation smoke';
  const path = join(cwd, 'README.md');
  const fixture = 'FILE-' + randomUUID();
  const memory = 'TURN-' + randomUUID();
  await writeFile(path, fixture + '\n');
  const first = await host.tool(owner, 'local_agent_delegate', { ...args, cwd, worktree: false,
    prompt: `Read README.md with a read tool and reply with its exact content. Remember ${memory} for my next turn; do not store it in a file.` });
  check(first.status === 'completed' && first.evidence?.writeBoundary === 'read-only' && first.evidence?.threadId &&
    first.response?.includes(fixture), 'The first read-only turn lacked the fixture or native thread identity');
  const second = await host.tool(owner, 'local_agent_delegate', { ...args, resume_run_id: first.runId,
    prompt: 'Without tools, give the exact TURN- word I asked you to remember in the preceding turn.' });
  check(second.status === 'completed' && second.evidence?.continuationMode === 'resumed_thread' &&
    second.evidence.threadId === first.evidence.threadId && second.response?.includes(memory), 'The resumed thread did not recall the fixture');
  check(await readFile(path, 'utf8') === fixture + '\n', 'The test file changed');
  console.log('PASS: native read-only delegation and same-thread continuation.');
}

async function expectRefusal(result, pattern) {
  try { await result; }
  catch (error) {
    check(pattern.test(error.message), 'Native tool returned an unexpected refusal');
    return;
  }
  throw new SmokeFailure('Native tool unexpectedly accepted the request');
}

function safeFailure(error) {
  if (error instanceof SmokeFailure) return error.message;
  let detail = error?.message ?? '';
  // Native foreground failures can carry a JSON terminal receipt. Report only fixed messages and an HTTP status.
  try {
    const receipt = JSON.parse(detail);
    if (typeof receipt?.error === 'string') detail = receipt.error;
  } catch { /* Preflight and probe failures are plain text. */ }
  const providerCode = /^OpenCode session\/prompt failed \(HTTP ([1-5]\d\d)\)/.exec(detail)?.[1];
  if (providerCode) return 'OpenCode provider returned HTTP ' + providerCode;
  if (/Untrusted OpenCode runtime file: \/usr\/bin\/bwrap\b/.test(detail)) return '/usr/bin/bwrap failed the production trust check';
  if (/OpenCode sandbox\/ACP exited .*bwrap:/.test(detail)) return 'The OS refused to start the inner OpenCode bubblewrap sandbox';
  if (/listen EPERM|listen EACCES/.test(detail)) return 'The OS blocked the local MCP listener';
  if (/OpenCode requires Linux x86-64/.test(detail)) return 'OpenCode requires Linux x86-64';
  if (/Configured opencode executable|CLI not detected/.test(detail)) return 'OpenCode executable unavailable';
  if (/OpenCode ACP requires version 2.5.1 and protocol 1/.test(detail)) return 'OpenCode ACP did not advertise version 2.5.1 and protocol 1';
  if (/Requested OpenCode model unavailable|OpenCode did not confirm the requested model|No supported anonymous OpenCode model/.test(detail))
    return 'OpenCode did not advertise or confirm the required model';
  if (/handshake failed|HTTP MCP transport unavailable/.test(detail)) return 'OpenCode HTTP MCP handshake failed';
  if (/timeout|deadline exceeded|operation was aborted/i.test(detail)) return 'Operation timed out or was cancelled';
  return 'Operation failed (diagnostic details suppressed)';
}
