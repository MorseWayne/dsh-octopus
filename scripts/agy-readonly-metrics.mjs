import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Read only the canonical retained files. Never print paths, prompts, command text,
// accounts, or exceptions containing them. Pre-instrumentation turns are not observations.
export async function readMetrics(dir) {
  const byVersion = new Map();
  let uninstrumentedOrOther = 0, unreadable = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    let files;
    try { files = await readdir(join(dir, entry.name), { withFileTypes: true }); }
    catch { unreadable++; continue; }
    for (const file of files) {
      if (!file.isFile() || !/^[1-9]\d*\.json$/.test(file.name)) continue;
      try {
        const record = JSON.parse(await readFile(join(dir, entry.name, file.name), 'utf8'));
        if (createHash('sha256').update(record.runId).digest('hex') !== entry.name ||
            !Number.isSafeInteger(record.turn) || `${record.turn}.json` !== file.name ||
            !['completed', 'failed', 'killed'].includes(record.status)) { unreadable++; continue; }
        const probe = record.evidence?.agyReadOnlyProbe;
        if (record.evidence?.writeBoundary !== 'read-only' || typeof probe?.observedTerminalRequest !== 'boolean') {
          uninstrumentedOrOther++; continue;
        }
        if (!['answer', 'report', 'missing', 'invalid_report'].includes(record.receipt?.delivery)) {
          unreadable++; continue;
        }
        // Accept a numeric build/version, not arbitrary peer-supplied text as a label.
        const version = typeof probe.cliVersion === 'string' && probe.cliVersion.length <= 48 && /^v?\d+(?:\.\d+){1,4}(?:-(?:alpha|beta|rc|dev)(?:[.-]?\d+)?)?$/.test(probe.cliVersion)
          ? probe.cliVersion : 'unknown';
        const row = byVersion.get(version) ?? { turns: 0, observedTerminal: 0, delivered: 0 };
        row.turns++;
        if (probe.observedTerminalRequest) row.observedTerminal++;
        if (record.receipt?.delivery === 'answer' || record.receipt?.delivery === 'report') row.delivered++;
        byVersion.set(version, row);
      } catch { unreadable++; }
    }
  }
  const versions = [...byVersion].sort(([a], [b]) => a.localeCompare(b)).map(([version, row]) => ({
    version, ...row, observedTerminalRate: row.observedTerminal / row.turns, deliveryRate: row.delivered / row.turns,
  }));
  return { versions, uninstrumentedOrOther, unreadable };
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/agy-readonly-metrics.mjs <local-agent-runs.json.turns directory>'); process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await readMetrics(process.argv[2]), null, 2)); }
    catch { console.error('Cannot read turn history directory.'); process.exitCode = 1; }
  }
}
