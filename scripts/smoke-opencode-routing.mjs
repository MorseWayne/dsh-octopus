// Opt-in checkout tests for native delegation, results, continuation, and the OpenCode bridge.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { createOfflineSession, launchOffline, mountOfflineRouter, offlineCommand, offlineModel, OfflineWitnessFailure,
  verifyOfflineNamespace } from './fixtures/opencode-offline.mjs';

const mode = process.argv[2];
const modes = ['--probe', '--live', '--bridge-denial', '--bridge-preflight', '--bridge-live', '--bridge-offline'];
const offlineWorker = mode === '--bridge-offline-worker';
const model = 'opencode/deepseek-v4.1-flash-free';
const teamQuery = 'team_task_get';
const teamPackage = '@deepseek-ai/dsh-tool-agent-team';
if (process.argv.length !== 3 || !(modes.includes(mode) || offlineWorker)) {
  console.log('Usage: node --experimental-strip-types scripts/smoke-opencode-routing.mjs ' + modes.join(' | '));
  console.log('--probe checks the native registration, model catalog, and HTTP MCP listing without a model prompt.');
  console.log('--live uses two real model turns and a synthetic temporary project.');
  console.log('--bridge-denial checks native refusal with host capabilities disabled, without a CLI or model.');
  console.log('--bridge-preflight checks the official Team plugin, owner, workspace, and local HTTP MCP expiry without a CLI or model.');
  console.log('--bridge-live checks HTTP MCP expiry locally and submits one real turn to ' + model + '.');
  console.log('--bridge-offline runs one real ACP and native Team get turn with a local scripted model in private Linux namespaces.');
  console.log('Set OPENCODE_SMOKE_BIN to override the default ~/.opencode/bin/opencode for --bridge-offline.');
  console.log('Bridge modes use the official alpha.4 Team plugin. Set DSH_INSTALL_DIR if it is outside the checkout dependencies.');
  process.exit(process.argv.includes('--help') ? 0 : 2);
}

class SmokeFailure extends Error {}
function check(condition, message) {
  if (!condition) throw new SmokeFailure(message);
}

const bridgeMode = mode.startsWith('--bridge-');
const bridgeDenial = mode === '--bridge-denial';
const bridgeLive = mode === '--bridge-live';
const bridgeTurn = bridgeLive || offlineWorker;
let stage = 'native host setup';
let ToolCallId, ToolStep;
try {
  let summary;
  if (mode === '--bridge-offline') {
    stage = 'offline namespace launcher';
    await launchOffline();
  } else {
    if (offlineWorker) {
      stage = 'offline namespace verification';
      await verifyOfflineNamespace();
      console.log('Offline namespace verified. Only loopback is present.');
    }
    stage = 'native host setup';
    summary = await run();
  }
  if (summary) console.log(summary);
} catch (error) {
  console.error('FAIL [' + stage + '] ' + safeFailure(error));
  process.exitCode = 1;
}

async function run() {
  // Keep DSH modules out of the offline launcher's outer process.
  [{ ToolCallId }, { ToolStep }] = await Promise.all([
    import('@deepseek-ai/dsh-llm'), import('@deepseek-ai/dsh-tools/pipeline'),
  ]);
  const { NativeHarness, safeRouting } = await import('../test/helpers.ts');
  const { createDefaultLocalAgentsConfig } = await import('../src/core/local-agents.ts');
  const routing = safeRouting();
  routing.localAgents = {
    ...createDefaultLocalAgentsConfig(), priority: 'local-first', timeoutSeconds: 80,
    agents: {
      codex: { enabled: false, command: '/nonexistent/octopus-smoke-codex' },
      agy: { enabled: false, command: '/nonexistent/octopus-smoke-agy' },
      opencode: { enabled: true, ...(bridgeDenial && { command: '/nonexistent/octopus-smoke-opencode' }),
        ...(offlineWorker && { command: offlineCommand }) },
    },
    hostCapabilities: {
      enabled: bridgeMode && !bridgeDenial, mnemonReadOnly: false, skills: false, readOnlyHelpers: false,
      allowedTools: bridgeMode ? [teamQuery] : [], allowWhitelistInReadOnly: bridgeMode,
    },
  };

  const host = await NativeHarness.create({ routing }, true, { mountRouter: !offlineWorker });
  const deadline = bridgeMode ? setTimeout(() => {
    host.signals.abort(new SmokeFailure('Smoke deadline expired'));
  }, bridgeTurn ? 115_000 : 10_000) : undefined;
  try {
    let offline;
    if (offlineWorker) {
      offline = createOfflineSession(async socket => {
        const before = offline.teamCalls();
        await expectSocketRefusal(socket, 'tools/call', offline.getArgs);
        check(offline.teamCalls() === before, 'The closed ACP socket executed an official Team query');
      });
      await mountOfflineRouter(host, routing, offline.session);
    }
    const cwd = join(host.directory, 'synthetic-project');
    await mkdir(cwd, { mode: 0o700 });
    if (bridgeMode) await mountTeamTools(host);
    const owner = await host.lead();
    const delegate = host.ctx.tools.get('local_agent_delegate', owner);
    check(delegate?.parameters.properties.agent.enum.includes('opencode'), 'OpenCode is absent from the native delegation schema');
    const args = { agent: 'opencode', category: 'scout', model: offlineWorker ? offlineModel : model, description: 'OpenCode read-only smoke',
      constraints: { requiresStrictReadOnly: true }, run_in_background: false };
    if (bridgeMode) {
      return await witnessBridge(host, owner, {
        ...args, cwd, worktree: false, constraints: { ...args.constraints, requiresMcpBridge: true },
      }, routing.localAgents.hostCapabilities, offline);
    }
    await probe(host, owner);
    if (mode === '--live') await witnessContinuation(host, owner, cwd, args);
  } finally {
    try { await host.close(); }
    finally { clearTimeout(deadline); }
  }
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
  if (bridgeTurn) {
    check(httpListed, 'The OpenCode sandbox did not complete HTTP MCP enumeration');
    check(open.signedIn !== true && !open.accounts?.length, 'Bridge smoke requires anonymous OpenCode');
  }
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

async function mountTeamTools(host) {
  stage = 'official alpha.4 Team plugin';
  const { hostPackageSources } = await import('../src/adapter/dsh/reviewed-coverage.ts');
  for (const require of hostPackageSources(host.ctx)) {
    let plugin;
    try {
      if (require(teamPackage + '/package.json').version !== '0.2.3-alpha.4') continue;
      plugin = require(teamPackage);
    } catch { continue; }
    host.fibers.push(await host.ctx.plugin(plugin));
    return;
  }
  throw new SmokeFailure('Set DSH_INSTALL_DIR to a DSH installation with the official alpha.4 Team plugin');
}

async function witnessBridge(host, owner, args, policy, offline) {
  stage = 'Team owner and workspace setup';
  const { alpha4Coverage } = await import('../src/adapter/dsh/reviewed-coverage.ts');
  const coverage = alpha4Coverage(host.ctx);
  const definition = host.ctx.tools.get(teamQuery, owner);
  check(definition?.parameters.properties.task_id.type === 'string', 'Official Team get tool unavailable in the owner registry');
  check(coverage.auditedRoot(owner)?.kind === 'native' && host.ctx.subagents.rootOf(owner) === owner &&
    host.ctx.agentTeams.isEnabled(owner), 'Expected a Team root with an audited native registry');
  const cwd = await realpath(args.cwd);
  const wd = host.ctx.workingDirectory;
  await wd.set(owner, cwd, host.signals.signal);
  check(wd.get(owner.session) === cwd && !wd.environment(owner.session), 'Expected the owner’s local synthetic workspace');

  const value = 'WITNESS-' + randomUUID();
  const task = await host.ctx.agentTeams.createTask(owner, {
    subject: 'Synthetic OpenCode bridge witness', description: value,
  }, host.signals.signal);
  let teamCalls = 0;
  let matchingReads = 0;
  let foreignOwner;
  const getArgs = { task_id: task.id };
  if (offline) {
    offline.teamCalls = () => teamCalls;
    offline.getArgs = getArgs;
  }
  const stopTracking = host.ctx.on('tools/result', (exec, outcome) => {
    if (exec.name !== teamQuery && exec.name !== 'team_task_list') return;
    if (foreignOwner && exec.agent === foreignOwner) return; // Explicit foreign-owner refusal below.
    teamCalls++;
    if (exec.agent === owner && exec.definition === definition && exec.arguments?.task_id === task.id &&
        !outcome.isError && outcome.value?.id === task.id && outcome.value?.description === value &&
        outcome.content.some(block => block.type === 'text' && block.text.includes(value))) matchingReads++;
  });

  try {
    const input = { ...args, cwd,
      prompt: `Call the Team MCP tool ending in team_task_get with task_id "${task.id}". Reply with the exact description returned by that tool.`,
    };
    if (bridgeDenial) {
      stage = 'disabled bridge refusal';
      await expectRefusal(nativeCall(host, owner, 'local_agent_delegate', input), /Required MCP bridge is disabled in settings/i);
      check(teamCalls === 0, 'The disabled bridge reached an official Team tool');
      check((await readdir(cwd)).length === 0, 'The synthetic workspace changed');
      return 'PASS: disabled host capabilities refused native delegation with zero official Team queries.';
    }

    stage = 'production bridge authorization';
    check(coverage.ownsTeamQuery?.(owner, definition), 'The production backend could not attest the official Team tool on this checkout');
    const { authorizeBridgeWorkspace } = await import('../src/adapter/engines/opencode/workspace.ts');
    check(typeof authorizeBridgeWorkspace === 'function', 'The production workspace authorization is unavailable on this checkout');
    const root = wd.get(owner.session);
    const workspace = await authorizeBridgeWorkspace(root, cwd);
    await expectRefusal(authorizeBridgeWorkspace(root, host.directory), /outside the owning session workspace/i);
    check(workspace.path === cwd && teamCalls === 0, 'Preflight changed the workspace identity or queried the Team');
    stage = 'local HTTP MCP deadline';
    await witnessExpiry(host, owner, policy, workspace, coverage, offline && getArgs);
    check(teamCalls === 0, 'MCP enumeration executed a Team query');
    console.log('Local HTTP MCP tools/list exposed only team_task_get; the same socket refused access after expiry.');
    if (!bridgeTurn) return 'PASS: official Team definition, native owner, workspace and grant expiry checked with zero Team queries.';

    await probe(host, owner, args.model);
    stage = 'OpenCode Team turn';
    const turn = await nativeCall(host, owner, 'local_agent_delegate', input);
    if (turn.status === 'background') {
      await nativeCall(host, owner, 'local_agent_cancel', { run_id: turn.runId, turn: turn.turn });
      throw new SmokeFailure('Foreground wait expired; native cancellation requested');
    }
    if (turn.status === 'failed' && typeof turn.error === 'string') throw new Error(turn.error);
    check(turn.status === 'completed' && turn.agent === 'opencode' && turn.cliModel === args.model &&
      turn.evidence?.writeBoundary === 'read-only' && turn.evidence?.threadId && turn.runId && turn.turn === 1 &&
      !turn.accountId && !turn.evidence?.accountId, 'Expected one completed anonymous read-only OpenCode turn');
    stage = 'official Team read and same-turn result';
    check(matchingReads > 0 && matchingReads === teamCalls, 'The owner’s official Team get did not return the seeded task through the native executor');
    const key = { run_id: turn.runId, turn: turn.turn };
    const result = await nativeCall(host, owner, 'local_agent_result', key);
    check(result.status === 'completed' && result.runId === key.run_id && result.turn === key.turn &&
      result.response?.includes(value) && turn.response === result.response, 'The retained result lacked the same turn’s Team value');
    if (offline) {
      const { call, echo, rejected, closed } = offline.evidence;
      check(call === 1 && echo === 1 && rejected === 0 && closed === 1 && result.response === value,
        'Expected one scripted call, one exact echo from its result, and one closed-socket refusal');
    }
    stage = 'Team and result isolation';
    const other = await host.lead('unrelated');
    await expectRefusal(nativeCall(host, other, 'local_agent_result', key), /not found in this session/i);
    check(host.ctx.agentTeams.listTasks(other).length === 0, 'The task escaped its own Team');
    if (offline) {
      check(host.ctx.tools.get(teamQuery, other) === definition, 'The foreign Team get definition was unavailable');
      foreignOwner = other;
      await expectRefusal(nativeCall(host, other, teamQuery, getArgs), /team task .* not found/i);
    }
    const after = await authorizeBridgeWorkspace(root, cwd);
    check(after.path === workspace.path && after.dev === workspace.dev && after.ino === workspace.ino &&
      (await readdir(cwd)).length === 0, 'The synthetic workspace changed');
    host.signals.signal.throwIfAborted();
    if (offline) console.log(`Same-turn receipt verified for run ${key.run_id}, turn ${key.turn}. Closed and expired sockets issued zero Team queries.`);
    return `PASS: ${matchingReads} official owner read(s), same-turn native result, and separate Team and result scopes.`;
  } finally {
    if (bridgeTurn) console.log(`Native Team query results: ${teamCalls}; verified reads for the synthetic task: ${matchingReads}.`);
    if (offline) console.log('Offline fixture evidence ' + JSON.stringify(offline.evidence));
    stopTracking();
  }
}

async function witnessExpiry(host, owner, policy, workspace, coverage, getArgs) {
  const { startLocalAgentCapabilityBridge } = await import('../src/adapter/dsh/local-agent-bridge.ts');
  const dir = join(host.directory, 'mcp-expiry');
  await mkdir(dir, { mode: 0o700 });
  const bridge = await startLocalAgentCapabilityBridge({
    ctx: host.ctx, agent: owner, cwd: workspace.path, policy, workspaceIdentity: workspace, readOnlyRun: true,
    originatingStep: ToolStep.capture(host.ctx.tools, owner),
    openCodeAuthorized: definition => policy.allowedTools.includes(definition.name) && coverage.ownsTeamQuery(owner, definition),
  });
  let close;
  let folder;
  try {
    check(bridge.openCode, 'The backend did not issue an OpenCode MCP grant');
    // Use the same short fd-based path as the relay, even under a long TMPDIR.
    folder = await open(dir);
    const socketPath = `/proc/self/fd/${folder.fd}/mcp.sock`;
    const expiry = AbortSignal.timeout(2_000);
    const signal = AbortSignal.any([expiry, host.signals.signal]);
    close = await bridge.openCode.openSocket(dir, signal);
    const init = await socketRpc(socketPath, 'initialize', signal);
    check(init.status === 200, 'Local HTTP MCP initialization failed');
    const list = await socketRpc(socketPath, 'tools/list', signal);
    const tools = JSON.parse(list.body).result?.tools;
    check(list.status === 200 && tools?.length === 1 && tools[0]?.name === teamQuery &&
      tools[0].inputSchema?.properties?.task_id?.type === 'string', 'Local HTTP MCP listing did not match the official Team get definition');
    await bridge.openCode.waitUntilReady(signal);
    if (getArgs) {
      const inactive = await socketRpc(socketPath, 'tools/call', signal, { name: teamQuery, arguments: getArgs });
      check(inactive.status === 200 && JSON.parse(inactive.body).result?.isError === true,
        'The grant accepted a Team query outside an active prompt');
    }

    if (!expiry.aborted) await once(expiry, 'abort', { signal: host.signals.signal });
    await expectSocketRefusal(socketPath, 'tools/list');
    if (getArgs) await expectSocketRefusal(socketPath, 'tools/call', getArgs);
  } finally {
    try { await close?.(); }
    finally {
      try { await bridge.dispose(); }
      finally { await folder?.close(); }
    }
  }
}

async function expectSocketRefusal(socketPath, method, getArgs) {
  const params = getArgs && { name: teamQuery, arguments: getArgs };
  const reply = await socketRpc(socketPath, method, AbortSignal.timeout(1_000), params).catch(error => {
    if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code)) return undefined;
    throw error;
  });
  check(!reply || reply.status === 401 || reply.status === 403, `The closed or expired MCP socket still accepted ${method}`);
}

function socketRpc(socketPath, method, signal, params) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path: '/mcp', method: 'POST', signal, agent: false,
      headers: { 'content-type': 'application/json' } }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    req.on('error', reject).end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  });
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
  if (error instanceof SmokeFailure || error instanceof OfflineWitnessFailure) return error.message;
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
