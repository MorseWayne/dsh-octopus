// Offline rollback. Operate only on a backup copy of a stopped state directory.
import { join, resolve } from 'node:path';
import { existsSync, lstatSync, realpathSync } from 'node:fs';

const [flag, dir, ...rest] = process.argv.slice(2);
if (flag !== '--offline-copy' || !dir || rest.length) {
  throw new Error('Usage: node scripts/inline-transcripts.mjs --offline-copy <copied-state-directory>');
}
const file = join(resolve(dir), 'local-agent-runs.json');
if (realpathSync.native(file) !== file || !lstatSync(file).isFile()) throw new Error('Invalid state copy');
const source = new URL('../src/adapter/dsh/local-agent-run-store.ts', import.meta.url);
const { LocalAgentRunStore } = await import(existsSync(source) ? source : '../lib/adapter/dsh/local-agent-run-store.js');
const store = new LocalAgentRunStore(file);
const { version, runs } = store.load();
if (version === 4) store.inlineTranscriptBlocks(runs);
console.log(version === 4 ? 'Converted the copied index to v3.' : 'The copy does not require conversion.');
