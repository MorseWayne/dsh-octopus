import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCategoryPrompt } from '../src/core/delegation.ts';
import { BUILTINS } from '../src/core/categories.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { scenarioRule } from '../src/core/scenario-routing.ts';
import { parseRoleProfiles, resolveRoleProfile, roleProfilePrompt, type RoleProfile } from '../src/core/role-profiles.ts';

const profile: RoleProfile = {
  profileId: 'backend',
  revision: 2,
  name: 'Backend',
  purpose: '负责后端业务与接口',
  responsibilities: ['domain-modeling', 'api-contract'],
  outputContract: '报告改动、测试、风险和未验证项',
  memoryMode: 'enabled',
  enabled: true,
};

test('role profiles parse strictly and scenario routes bind by stable ID', () => {
  const input = {
    version: 3,
    profiles: { backend: profile },
    scenarioRoutes: { engineering: { profile: 'backend' } },
  };
  const parsed = parseRoutingConfig(input);
  assert.deepEqual(parsed.profiles?.backend, profile);
  assert.deepEqual(scenarioRule(parsed.scenarioRoutes, 'deep'), { profile: 'backend' });
  assert.equal(resolveRoleProfile(parsed.profiles, undefined, 'backend')?.revision, 2);
  assert.equal(resolveRoleProfile(parsed.profiles, 'backend', undefined)?.profileId, 'backend');
  assert.equal(resolveRoleProfile({ backend: { ...profile, enabled: false } }, undefined, 'backend'), undefined);
  assert.throws(() => parseRoutingConfig({ ...input, scenarioRoutes: { engineering: { profile: 'missing' } } }), /unknown profile/);
  assert.throws(() => parseRoleProfiles({ Backend: profile }), /invalid profile ID/);
  assert.throws(() => parseRoleProfiles({ backend: { ...profile, profileId: 'other' } }), /must match the map key/);
});

test('profile changes are part of routing fingerprint while old config stays unchanged', () => {
  const base = { version: 3 };
  const withProfile = { ...base, profiles: { backend: profile }, scenarioRoutes: { engineering: { profile: 'backend' } } };
  assert.notEqual(routingConfigFingerprint(base), routingConfigFingerprint(withProfile));
  assert.equal(parseRoutingConfig(base).profiles, undefined);
});

test('role prompt carries responsibilities, output contract and Mnemon read policy', () => {
  const prompt = roleProfilePrompt(profile);
  assert.match(prompt, /Role profile: backend · revision 2/);
  assert.match(prompt, /domain-modeling/);
  assert.match(prompt, /Output contract/);
  assert.match(prompt, /Mnemon read-only/);
  const category = { ...BUILTINS.deep, origin: 'builtin' as const, id: 'deep' };
  const full = buildCategoryPrompt(category, 'Implement the API.', { roleProfile: profile });
  assert.match(full, /\[Task category: deep\]/);
  assert.match(full, /\[Role profile: backend · revision 2\]/);
});

test('disabled role prompt explicitly forbids Mnemon access', () => {
  const disabled = { ...profile, memoryMode: 'disabled' as const };
  assert.match(roleProfilePrompt(disabled), /do not use Mnemon memory tools/);
});
