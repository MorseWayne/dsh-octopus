import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalogRow, zero } from './fixtures/opencode-catalog.ts';
import { OPENCODE_ELF_SHA256 } from '../src/adapter/engines/opencode/pinned-cli.ts';
export { OPENCODE_ELF_SHA256 };

// Synthetic filesystem and child processes only for this import of the launcher.
// No kernel namespace support, credentials, network or installed CLI are needed.
const launches: string[][] = [];
const disposed: string[] = [];
const pins: string[] = [];
export const realpath = async (path: string) => path === tmpdir() ? '/scratch' : path;
export const lstat = async (path: string) => ({
  uid: 0, mode: 0o755, isDirectory: () => true, isFile: () => path !== '/',
});
export const mkdtemp = async (prefix: string) => prefix + launches.length;
export const mkdir = async () => {};
export const writeFile = async (_: string, content: string) => assert.doesNotMatch(content, /PRIVATE/);
export const rm = async (path: string) => { disposed.push(path); };
export const pinOpenCodeCli = async () => ({ fd: 3, close: async () => {} });
export const openCodeCliFingerprint = async () => 'synthetic';
export const snapshotOpenCodeCli = async (_: string, digest: string) => {
  pins.push(digest);
  return pinOpenCodeCli();
};
export function spawnOwnedProcess(bin: string, args: string[], cwd: string, env: object, opts: object) {
  launches.push(args);
  assert.equal(bin, '/usr/bin/bwrap');
  assert.equal(cwd, '/');
  assert.deepEqual(env, {});
  assert.deepEqual(opts, { useDelegation: false, pinnedFile: 3, dataPipe: false });
  const rows = args.includes('OPENCODE_CONFIG_CONTENT')
    ? [catalogRow('zen-only'), catalogRow('premium', [{ ...zero, input: 1 }])]
    : [{ ...catalogRow('new-3.5'), package: '@opencode/ai/providers/openai-compatible',
      settings: { apiKey: 'public', baseURL: 'https://opencode.ai/inference/openai/v1' },
      capabilities: { input: ['text'], tools: true }, variants: [{ id: 'high' }] }];
  const child = spawn(process.execPath, args.at(-1)?.includes('api model.list')
    ? ['-e', 'require("node:fs").writeSync(1,process.argv[1])', JSON.stringify({ location: { directory: '/workspace' }, data: rows })]
    : [fileURLToPath(new URL('./fixtures/opencode-acp.mjs', import.meta.url)), 'catalog-ok'], { env: {} });
  return { child, stop: () => child.kill() };
}

test('catalog checks only the ACP handshake, with no anonymous or synthetic Zen inventory', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async () => {
  const path = new URL('../src/adapter/engines/opencode/sandbox.ts?catalogFixture', import.meta.url).href;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === path && ['node:fs/promises', './pinned-cli.ts', '../agy/acp/process-tree.ts'].includes(specifier))
      return { shortCircuit: true, url: import.meta.url };
    return next(specifier, context);
  } });
  const { sandboxSession } = await import(path).finally(() => hooks.deregister());
  const basic = await sandboxSession({ command: '/synthetic', signal: AbortSignal.timeout(5000), catalogProbe: true });
  assert.deepEqual(basic.models, []);
  assert.equal(basic.keylessCatalog, undefined);
  assert.equal(launches.length, 1);
  await assert.rejects(sandboxSession({command:'/synthetic',signal:AbortSignal.timeout(5000),
    prompt:'PRIVATE',model:'opencode/big-pickle'}), /opencode_denied/);
  assert.equal(launches.length, 1);
  assert.deepEqual(pins, []);
  for (const [i, args] of launches.entries()) {
    const line = args.join(' ');
    assert.match(line, /--unshare-all .*--clearenv/);
    assert.match(line, /--tmpfs \/home\/agent .*--setenv HOME \/home\/agent /);
    assert.match(line, /--setenv OPENCODE_DISABLE_MODELS_FETCH 1/);
    assert.doesNotMatch(line, /--share-net|--ro-bind-data|provider\.sock|mcp\.sock|HTTPS_PROXY|PRIVATE/);
    assert.equal(disposed[i], '/scratch/octo-oc-' + i);
    assert.ok(line.includes('--ro-bind ' + disposed[i] + '/workspace /workspace'));
    assert.match(line, /exec \/bin\/opencode acp$/);
    assert.doesNotMatch(line, /OPENCODE_CONFIG_CONTENT|apiKey|model.list/);
  }
});
