import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinOpenCodeCli } from '../src/adapter/engines/opencode/pinned-cli.ts';
import { spawnOwnedProcess } from '../src/adapter/engines/agy/acp/process-tree.ts';

test('OpenCode launcher pins an owner-controlled file across a package update', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'octopus-pinned-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Match a typical install under a user-private group, without trusting the directory for a second lookup.
  await chmod(dir, 0o775);
  const path = join(dir, 'opencode');
  await writeFile(path, 'first executable', { mode: 0o755 });
  const pinned = await pinOpenCodeCli(path);
  try {
    await unlink(path);
    await writeFile(path, 'replacement executable', { mode: 0o755 });
    const { child } = spawnOwnedProcess(process.execPath,
      ['-e', `process.stdout.write(require('node:fs').readFileSync('/proc/self/fd/3'))`],
      dir, {}, { useDelegation: false, pinnedFile: pinned.fd });
    let data = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { data += chunk; });
    child.stdin.end();
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.equal(data, 'first executable');
  } finally { await pinned.close(); }
  await chmod(path, 0o775);
  await assert.rejects(pinOpenCodeCli(path), /group\/world write/);
});
