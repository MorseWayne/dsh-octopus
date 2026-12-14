// Offline catalog and read-only process layout for the fork regression test.
import { join } from 'node:path';
import { parseModelMetadata } from '../../src/adapter/engines/opencode/catalog.ts';

const modelPort = 18445;
const modelId = 'flint-40b-free';
export const offlineModel = `opencode/${modelId}`;
export const offlineForkModel = 'opencode/deepseek-v4.1-flash-free';
// This sibling namespace has no model catalog service or provider credentials.
// Only the local scripted endpoint has a known zero price; ACP must ALSO list it.
export function offlineCatalog(model = offlineModel) {
  requireFixture(model === offlineModel || model === offlineForkModel, 'Unknown offline fixture model.');
  const id = model.slice('opencode/'.length);
  return parseModelMetadata([{ providerID: 'opencode', id, modelID: id, type: 'chat', enabled: true,
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    capabilities: { tools: true, input: ['text'], output: ['text'] } }], 'keyless');
}
const modelPath = '/fixture/v1';
const testSandbox = ['--unshare-all', '--unshare-user', '--disable-userns', '--unshare-net', '--new-session', '--die-with-parent',
  '--uid', '0', '--gid', '0', '--cap-drop', 'ALL', '--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
export class OfflineWitnessFailure extends Error {}
function requireFixture(condition, message) {
  if (!condition) throw new OfflineWitnessFailure(message);
}

function modelConfig(toolNames, selected) {
  const id = selected.slice('opencode/'.length);
  const provider = '@opencode/ai/providers/openai-compatible';
  const settings = { baseURL: `http://127.0.0.1:${modelPort}${modelPath}` };
  return {
    model: selected, small_model: selected, enabled_providers: ['opencode'],
    agents: Object.fromEntries(['title', 'summary', 'compaction'].map(name => [name, { model: selected }])),
    providers: { opencode: {
      package: provider, settings,
      models: { [id]: { modelID: id, package: provider, settings,
        capabilities: { tools: true, input: ['text'], output: ['text'] } } },
    } },
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'opencode', effect: 'allow' }],
    permissions: [{ action: '*', resource: '*', effect: 'deny' },
      ...toolNames.map(action => ({ action, resource: '*', effect: 'allow' }))],
  };
}

export function offlineAcpLaunch(phase, dir, selected = offlineModel) {
  requireFixture(phase === 'probe', 'Unknown offline ACP phase.');
  requireFixture(selected === offlineModel || selected === offlineForkModel, 'Unknown offline fixture model.');
  const names = ['workspace', 'rules', 'data'];
  const libs = '/lib/x86_64-linux-gnu';
  const loader = '/lib64/ld-linux-x86-64.so.2';
  const args = [...testSandbox, '--tmpfs', '/home/agent', '--perms', '0700', '--dir', '/tmp/runtime',
    '--ro-bind', '/proc/self/fd/3', '/bin/opencode', '--ro-bind', '/usr/bin/socat', '/bin/socat',
    '--ro-bind', '/usr/bin/dash', '/bin/sh', '--ro-bind', libs, libs, '--ro-bind', loader, loader,
    '--ro-bind', join(dir, 'hosts'), '/etc/hosts', '--ro-bind', join(dir, 'passwd'), '/etc/passwd'];
  const environment = {
    HOME: '/home/agent', PATH: '/bin', SHELL: '/bin/sh', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp/runtime',
    OPENCODE_DB: '/data/opencode.db', OPENCODE_CONFIG_DIR: '/rules', OPENCODE_CONFIG_CONTENT: JSON.stringify(modelConfig([], selected)),
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
  };
  for (const [name, value] of Object.entries(environment)) args.push('--setenv', name, value);
  // Parent pins each scratch entry before spawn. Close the inherited descriptors
  // in the shell after bwrap has mounted them, including the writable data fd.
  let command = 'exec 3<&-';
  for (const [index, name] of names.entries()) {
    const fd = index + 4;
    args.push(name === 'data' ? '--bind' : '--ro-bind', '/proc/self/fd/' + fd, '/' + name);
    command += ` ${fd}<&-`;
  }
  command += '; ';
  args.push('--chdir', '/workspace', '--remount-ro', '/', '--', '/bin/sh', '-c', command + 'exec /bin/opencode acp');
  return { args, names };
}
