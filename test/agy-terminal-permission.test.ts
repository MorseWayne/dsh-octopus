import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { agyTerminalGate, type ConfinedActionReviewer, type TerminalState } from '../src/adapter/dsh/agy-terminal-permission.ts';
import { parseLocalAgentsConfig } from '../src/core/local-agents.ts';

const posix = {skip: process.platform === 'win32'};
const query = "find . -maxdepth 4 -not -path '*/.*' -not -path './node_modules*' -name '*turn-driver*' -o -name '*.ts' | sort";
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'work'); mkdirSync(cwd); mkdirSync(join(cwd, 'sub'));
  writeFileSync(join(cwd, 'package.json'), '{}'); writeFileSync(join(cwd, 'note'), '');
  writeFileSync(join(dir, 'outside'), ''); symlinkSync(dir, join(cwd, 'escape'), 'dir');
  return {dir, state: {cwd, allowWrite:true, reviewEnabled:true, active:true} satisfies TerminalState};
}
function frame(command: string) {
  return {toolCall:{kind:'execute',name:'run_command',toolCallId:'a',rawInput:{CommandLine:command} as Record<string,unknown>},
    options:['allow_always','allow_once','reject_once'].map(kind => ({kind,optionId:kind}))};
}
const allowed = {outcome:{outcome:'selected',optionId:'allow_once'}};
const reject = {outcome:{outcome:'selected',optionId:'reject_once'}};

test('validate literal tokens, every path/pipe segment and option sources in both modes', posix, async t => {
  const {dir,state} = setup(t);
  for (const allowWrite of [false,true]) {
    const decide = (f: ReturnType<typeof frame>) => agyTerminalGate(() => ({...state,allowWrite}), new AbortController().signal)(f);
    for (const cmd of [query,'find sub -type f |sort','find . -type d -print','pwd','cat note','rg --no-config --no-ignore -n "hello world" note','git --version',
      'git --no-pager --no-optional-locks diff --no-index --no-ext-diff --no-textconv -- note package.json']) {
      assert.deepEqual((await decide(frame(cmd))).decision, allowed, cmd);
    }
    for (const cmd of ['find . -name *.ts', 'find escape/outside -name x', 'find . -name x -o -delete', 'find . -name x | sort -o note',
      'cat ../outside','ls escape/outside','cat note | sort','pwd || pwd','find . | sort | sort','ls\ncat note','cat "$(pwd)"',
      'head --follow note','wc --files0-from=note','git status','git diff --stat', 'touch ../outside','mkdir escape/new',
      'node script','npm test -- extra','find . -o -name x','find . -not','find . -name x && pwd']) {
      assert.deepEqual((await decide(frame(cmd))).decision, reject, cmd);
    }
    for (const extra of [{Cwd:dir}, {cwd:'escape'},{workdir:dir},{Cwd:null},{Cwd:''},{env:{}},{args:[]}, {Unsandboxed:true}, {arbitrary:true}]) {
      const f=frame(query); Object.assign(f.toolCall.rawInput,extra); assert.deepEqual((await decide(f)).decision,reject);
    }
    const conflict = frame(query); Object.assign(conflict.toolCall, {args:{command:'pwd'}}); assert.deepEqual((await decide(conflict)).decision,reject);
    Object.assign(conflict.toolCall, {args:{cwd:'sub'}}); assert.deepEqual((await decide(conflict)).decision,reject);
    Object.assign(conflict.toolCall, {args:{command:query,cwd:'sub'}}); assert.deepEqual((await decide(conflict)).decision,reject);
    Object.assign(conflict.toolCall, {args:[]}); assert.deepEqual((await decide(conflict)).decision,reject);
    const duplicate=frame(query); duplicate.options[0]!.optionId='allow_once'; assert.equal((await decide(duplicate)).decision.outcome.outcome,'cancelled');
    const persistent=frame('pwd'); persistent.options.splice(1,1); assert.deepEqual((await decide(persistent)).decision,reject);
    for(const cmd of ['touch new','mkdir new','cp note new','mv note new','rm note','rmdir sub']) {
      const reply = await decide(frame(cmd));
      assert.deepEqual(reply.decision,allowWrite ? allowed : reject,cmd);
      if (!allowWrite) assert.equal(reply.denied, 'write operation in read-only turn');
    }
  }
  linkSync(join(dir,'outside'),join(state.cwd,'alias'));
  assert.deepEqual((await agyTerminalGate(()=>state,new AbortController().signal)(frame('touch alias'))).decision,reject);
});

test('review is an independent opt-in; unconfined, out-of-scope, read-only, previously denied or invalid choices never send', posix, async t => {
  const {state} = setup(t);
  assert.notEqual(parseLocalAgentsConfig({}).agyPermissionReview,true);
  assert.equal(parseLocalAgentsConfig({agyPermissionReview:true}).agyPermissionReview,true);
  assert.throws(()=>parseLocalAgentsConfig({agyPermissionReview:1}),/boolean/);
  let calls=0;
  const reviewer = {lease:()=>undefined,review:async()=>{calls++;return 'allow_once';}};
  for (const [enabled,write,cmd] of [[true,true,'npm test'],[false,true,'npm test'],[true,false,'npm test'],[true,true,'npm test -- token'],[true,true,'cat ../outside']] as const) {
    const gate=agyTerminalGate(()=>({...state,allowWrite:write,reviewEnabled:enabled}),new AbortController().signal,reviewer);
    assert.deepEqual((await gate(frame(cmd))).decision,reject);
  }
  const lease={}; const gate=agyTerminalGate(()=>state,new AbortController().signal,{...reviewer,lease:()=>lease});
  const first=frame('npm test');first.options.splice(1,1);assert.deepEqual((await gate(first)).decision,reject);
  const retry=frame('npm test');retry.toolCall.toolCallId='different';retry.toolCall.rawInput={command:'npm test'};
  assert.equal((await gate(retry)).denied,'previously denied');assert.equal(calls,0);
});

test('simulated confined executor only: exact once, minimal payload, stale or ambiguous results refused', posix, async t => {
  for(const change of ['none','options','command','policy','disabled','owner','binding','target','abort','timeout','error','ambiguous']) {
    const {state} = setup(t); const controller=new AbortController(); const f=frame('npm test');
    Object.assign(f.toolCall,{title:'synthetic private text'});
    let lease: object | undefined = {}; let calls=0;
    const reviewer: ConfinedActionReviewer = {lease:()=>lease,review:async payload=>{
      calls++;assert.deepEqual(payload,{goal:'validate delegated workspace',command:'npm test',directory:'.'});
      switch(change) {
        case 'options':f.options[1]!.optionId='changed';break;
        case 'command':f.toolCall.rawInput.CommandLine='npm run lint';break;
        case 'policy':state.allowWrite=false;break;
        case 'disabled':state.reviewEnabled=false;break;
        case 'owner':state.active=false;break;
        case 'binding':lease=undefined;break;
        case 'target':renameSync(join(state.cwd,'package.json'),join(state.cwd,'old'));writeFileSync(join(state.cwd,'package.json'),'{}');break;
        case 'abort':controller.abort();break;
        case 'timeout':await new Promise(r=>setTimeout(r,30));break;
        case 'error':throw Error('private detail');
        case 'ambiguous':return {result:'probably allowed'};
      }
      return 'allow_once';
    }};
    const gate=agyTerminalGate(()=>state,controller.signal,reviewer,change==='timeout'?5:2000);
    assert.deepEqual((await gate(f)).decision,change==='none'?allowed:reject,change);
    assert.equal(calls,1,change);
    if(change==='none') assert.deepEqual((await gate(f)).decision,reject);
    assert.equal(calls,1);
  }
});
