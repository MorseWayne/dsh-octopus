import assert from 'node:assert/strict';

// No checkout dependencies are needed to start the probe. Accept a canonical
// version (including prerelease/build identifiers), never an npm range or tag.
const num = '(?:0|[1-9][0-9]*)';
const pre = `(?:${num}|[0-9]*[a-zA-Z-][a-zA-Z0-9-]*)`;
export const exactVersion = new RegExp(`^${num}\\.${num}\\.${num}(?:-${pre}(?:\\.${pre})*)?(?:\\+[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*)?$`);

export function declaredHosts({ engines, peerDependencies }) {
  const hosts = engines.dsh.split('||').map(s => s.trim());
  assert.ok(hosts.every(v => exactVersion.test(v)) && new Set(hosts).size === hosts.length,
    'engines.dsh must enumerate distinct exact host versions');
  for (const [name, version] of Object.entries(peerDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, engines.dsh, 'Mismatched host peer: ' + name);
  }
  return hosts;
}
