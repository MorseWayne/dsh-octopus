import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offlineAcpLaunch, offlineModel, offlineCatalog } from '../scripts/fixtures/opencode-offline.mjs';
import { openCodeInventory } from '../src/adapter/engines/opencode/catalog.ts';

const model = offlineModel.split('/')[1];
test('the synthetic catalog grants no other observed model a price or anonymous eligibility', () => {
  const rows = [offlineModel, 'opencode/unverified-free'].map(id => ({ id, label: id, efforts: [] }));
  const inventory = openCodeInventory({ models: rows, keylessCatalog: offlineCatalog() }, []);
  assert.deepEqual(inventory.models.filter(row => row.openCode?.anonymous).map(row => row.id), [offlineModel]);
  assert.equal(inventory.models.find(row => row.id === rows[1]!.id)?.openCode?.price, 'unknown');
  assert.deepEqual(inventory.accounts, []);
});

test('the fork probe has a fixed binary and cannot mount any model or tool socket', () => {
  const {args, names} = offlineAcpLaunch('probe', '/host/fixture');
  assert.deepEqual(names, ['workspace','rules','data']);
  for (const flag of ['--unshare-user','--disable-userns','--unshare-net','--clearenv']) assert.ok(args.includes(flag));
  for (const forbidden of ['--share-net','/checkout','HTTPS_PROXY']) assert.ok(!args.includes(forbidden));
  assert.deepEqual(args.flatMap((arg,i)=>arg==='--bind' ? [args[i+2]] : []), ['/data']);
  assert.match(args.at(-1)!, /exec \/bin\/opencode acp$/);
  assert.doesNotMatch(args.at(-1)!, /UNIX-CONNECT/);
  const config = JSON.parse(args[args.indexOf('OPENCODE_CONFIG_CONTENT')+1]!);
  assert.deepEqual(config.permissions, [{action:'*',resource:'*',effect:'deny'}]);
  assert.throws(()=>offlineAcpLaunch('turn','/host/fixture'), /unknown offline ACP phase/i);
});
