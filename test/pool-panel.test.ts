import assert from 'node:assert/strict';
import {test} from 'node:test';
import {poolEn, poolZh} from '../src/ui/pool-copy.ts';

test('pool copy keys have matching en/zh placeholders', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  for (const key of Object.keys(poolEn) as (keyof typeof poolEn)[]) {
    assert.ok(typeof poolZh[key] === 'string' && poolZh[key].length > 0, `missing zh copy for ${key}`);
    assert.deepEqual(placeholders(poolZh[key]), placeholders(poolEn[key]), `placeholder mismatch for ${key}`);
  }
});
