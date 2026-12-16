import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatAgyStatusReport } from '../src/adapter/engines/agy/runtime/doctor.ts';
import type { AccountHealthSnapshot, AccountQuotaGroup } from '../src/core/agy-types.ts';
import { lowQuotaWarnings, nextAccountExpiry } from '../src/ui/store/agy/account-display.ts';
import { accountAttention } from '../src/ui/store/agy/runtime-display.ts';
import { makeAgySnapshot } from './native-ui-helpers.ts';

const now = 1_700_000_000_000;

function warnings(groups: AccountQuotaGroup[]) {
  const quota = { sampledAt: now, groups };
  const account: AccountHealthSnapshot = {
    id: 'a', label: 'a', enabled: true, hasSandboxHome: true, activeLeases: 0,
    families: {}, lastError: null, lastUsedAt: null, quota,
  };
  const report = formatAgyStatusReport(makeAgySnapshot({ accounts: [account] }), now);
  return {
    card: lowQuotaWarnings(quota, now),
    attention: accountAttention(account, now),
    status: report.match(/低配额预警\[.*?\]/)?.[0] ?? '',
    expiry: nextAccountExpiry(account, now),
  };
}

test('exhausted weekly Claude and GPT quota leaves healthy Gemini quiet and keeps quota details', () => {
  const groups = [
    { name: 'Gemini Models', fiveHour: { remainingFraction: 0.94 }, sevenDay: { remainingFraction: 0.91 } },
    { name: 'Claude and GPT models', sevenDay: { remainingFraction: 0, resetAt: now + 1000 } },
  ];
  const original = structuredClone(groups);
  assert.deepEqual(warnings(groups), { card: [], attention: '', status: '', expiry: now + 1000 });
  assert.deepEqual(groups, original);
});

test('known third-party groups alone never warn for either window', () => {
  for (const name of [
    'Claude and GPT models', 'Claude & GPT (shared)', 'Claude Models', 'GPT Models',
    '  cLaUdE   AND\tgpt MODELS  ', ' CLAUDE&gpt (SHARED) ',
  ]) {
    const group = { name, fiveHour: { remainingFraction: 0.05 }, sevenDay: { remainingFraction: 0 } };
    assert.deepEqual(warnings([group]), { card: [], attention: '', status: '', expiry: undefined }, name);
  }
});

test('low and exhausted Gemini windows still warn alongside third-party quota', () => {
  const result = warnings([
    { name: 'Claude & GPT (shared)', fiveHour: { remainingFraction: 0 }, sevenDay: { remainingFraction: 0.1 } },
    { name: 'Gemini Models', fiveHour: { remainingFraction: 0.15 }, sevenDay: { remainingFraction: 0 } },
  ]);
  assert.deepEqual(result.card, [
    { group: 'Gemini Models', windowLabel: '5 小时', remainingFraction: 0.15, exhausted: false },
    { group: 'Gemini Models', windowLabel: '7 天', remainingFraction: 0, exhausted: true },
  ]);
  assert.equal(result.attention, '配额偏低');
  assert.equal(result.status, '低配额预警[Gemini Models 5h=15%, Gemini Models 7d=0%]');
});

test('unknown and mixed names keep active warnings and ignore expired windows', () => {
  for (const name of ['Other', 'GPT Models Preview', 'Gemini + Claude Models', 'Claude and GPT models + Gemini']) {
    const result = warnings([{ name, fiveHour: { remainingFraction: 0, resetAt: now }, sevenDay: { remainingFraction: 0.1 } }]);
    assert.deepEqual(result.card, [{ group: name, windowLabel: '7 天', remainingFraction: 0.1, exhausted: false }]);
    assert.equal(result.attention, '配额偏低');
    assert.equal(result.status, '低配额预警[' + name + ' 7d=10%]');
  }
});
