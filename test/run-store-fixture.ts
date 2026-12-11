import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function runDetailPath(storagePath: string, runId: string): string {
  const manifest = JSON.parse(readFileSync(storagePath, 'utf8'));
  const entry = manifest.runs.find((run: { runId: string }) => run.runId === runId);
  return join(storagePath + '.runs', entry.file);
}
