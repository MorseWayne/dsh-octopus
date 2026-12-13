import assert from 'node:assert/strict';
import { spawnOwnedProcess } from '../../src/adapter/engines/agy/acp/process-tree.ts';
import { exchange } from '../../src/adapter/engines/opencode/acp.ts';
import { snapshotOpenCodeCli } from '../../src/adapter/engines/opencode/pinned-cli.ts';
import type { SandboxSession } from '../../src/adapter/engines/opencode/sandbox.ts';
import { deliverZenConfig, zenConfig } from '../../src/adapter/engines/opencode/zen.ts';

// The peer receives the synthetic secret only through FD 4. Exercise fragmented
// echoes, diagnostic paths, pinned FD 3 and read-to-EOF using real child pipes.
const peer = `
const fs = require('node:fs');
const crypto = require('node:crypto');
if (fs.readFileSync(3, 'utf8') !== 'synthetic ACP peer') process.exit(11);
const config = JSON.parse(fs.readFileSync(4, 'utf8'));
const key = config.providers.opencode.settings.apiKey;
if (JSON.stringify([process.argv, process.env]).includes(key)) process.exit(12);
const send = msg => fs.writeSync(1, JSON.stringify({jsonrpc:'2.0', ...msg})+'\\n');
const currentValue = config.model;
const configOptions = [{ id:'model', type:'select', currentValue, options:[{value:currentValue},{value:'opencode/paid'}] }];
const withEffort = value => [...configOptions, { id:'effort', type:'select', currentValue:value,
  options:[{value:'high'},{value:'default'}] }];
let selected = false;
const thread = 'ses_named';
const chunk = text => send({method:'session/update',params:{sessionId:thread, update:{
  sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
require('node:readline').createInterface({input:fs.createReadStream('',{fd:0})}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if(method==='initialize') return send({id,result:{protocolVersion:1, agentInfo:{version:'2.5.1'}, agentCapabilities:{loadSession:true}}});
  if(method==='session/new'||method==='session/load') return send({id,result:{sessionId:thread,configOptions}});
  if(method==='session/set_config_option') {
    if (params.configId==='effort') {
      if (!selected || params.value!=='high') process.exit(15);
      return send({id,result:{configOptions:withEffort(params.value)}});
    }
    if (params.value!==currentValue || config.small_model!==currentValue ||
        Object.values(config.agents).some(agent=>agent.model!==currentValue)) process.exit(14);
    selected=true;
    return send({id,result:{configOptions:withEffort('default')}});
  }
  if(method!=='session/prompt') return;
  switch(params.prompt[0].text) {
    case 'leak': chunk(key.slice(0, 3)); chunk(key.slice(3)); break;
    case 'stderr': fs.writeSync(2,key); process.exit(13);
    case 'limited': return send({id,error:{message:key,data:{status:429,body:key}}});
    case 'error': return send({id,error:{message:key}});
    case 'malformed': return fs.writeSync(1,key+'\\n');
    case 'hang': chunk('ready'); return;
    default: chunk(crypto.createHash('sha256').update('Bearer '+key).digest('hex'));
  }
  send({id,result:{stopReason:'end_turn'}});
});`;

export async function sandboxSession(input: SandboxSession) {
  const { identity, signal } = input;
  assert.ok(identity);
  const cli = await snapshotOpenCodeCli(input.command, identity.digest, identity.binding, input.dataDir!, signal);
  try {
    const key = await identity.readKey();
    const config = zenConfig(input.model!, key, input.mcp, input.selection, input.effort);
    const { child, stop } = spawnOwnedProcess(process.execPath, ['-e', peer], input.dataDir!, {}, {
      useDelegation: false, pinnedFile: cli.fd, dataPipe: true,
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      const [response] = await Promise.all([exchange(child, signal, input, key), deliverZenConfig(child, config)]);
      return response;
    } finally { stop(); await closed; }
  } finally { await cli.close(); }
}
