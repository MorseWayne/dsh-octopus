import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptySampleReason } from '../src/ui/empty-sample.ts';
import { indexCatalog } from '../src/ui/catalog-index.ts';
import { previewSample, type GrantSnapshot } from '../src/ui/preview-evidence.ts';

const provider = 'openai-codex', model = 'gpt-6.2-sol';
const catalog = indexCatalog({groups:[{id:provider,name:provider,models:[{id:model,name:model,reasoning:{efforts:[{id:'high',name:'high'}]}}]}], failures:[{id:'antigravity-acp',name:'Other channel',message:'Unavailable'}]});
const denied: GrantSnapshot = {status:'ready',writable:false,value:{enabled:true,allowedModels:[]}};
test('empty preview explains only selected routes and separates missing research, grants, and partial catalog', () => {
  const rows = previewSample('fix','balanced',catalog,true,denied,undefined,[{provider,model}]).rows;
  assert.equal(emptySampleReason(rows,true,false,false),'profileMissing');
  assert.equal(emptySampleReason(rows,false,false,false),'notVerified');
  assert.equal(emptySampleReason(rows,true,true,false),'poolEmpty');
  const missing = previewSample('fix','balanced',catalog,true,denied,undefined,[{provider:'other',model}]).rows;
  assert.equal(emptySampleReason(missing,true,false,true),'poolUnknownPreview');
  const all = previewSample('fix','balanced',catalog,true,denied).rows;
  assert.equal(emptySampleReason(all,true,false,false),'incompletePool');
  const unchecked = previewSample('fix','balanced',catalog,true,{status:'loading',writable:false},undefined,[{provider,model}]).rows;
  assert.equal(emptySampleReason(unchecked,true,false,false),'grantUnknown');
});
