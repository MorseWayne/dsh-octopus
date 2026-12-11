import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseLocalAgentsConfig } from '../src/core/local-agents.ts';
import { staticTerminalReply, type TerminalState } from '../src/adapter/dsh/agy-terminal-permission.ts';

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

test('AGY terminal review requires explicit opt-in', () => {
  assert.notEqual(parseLocalAgentsConfig({}).agyPermissionReview, true);
  assert.equal(parseLocalAgentsConfig({ agyPermissionReview: true }).agyPermissionReview, true);
  assert.throws(() => parseLocalAgentsConfig({ agyPermissionReview: 1 }), /boolean/);
});

test('validate literal tokens, every path/pipe segment and option sources in both modes', posix, t => {
  const {dir,state} = setup(t);
  for (const allowWrite of [false,true]) {
    const decide = (f: ReturnType<typeof frame>) => staticTerminalReply(f, {...state, allowWrite});
    for (const cmd of [query,'find sub -type f |sort','find . -type d -print','pwd','cat note','rg --no-config --no-ignore -n "hello world" note','git --version',
      'git --no-pager --no-optional-locks diff --no-index --no-ext-diff --no-textconv -- note package.json']) {
      assert.deepEqual(decide(frame(cmd)).decision, allowed, cmd);
    }
    for (const cmd of ['find . -name *.ts', 'find escape/outside -name x', 'find . -name x -o -delete', 'find . -name x | sort -o note',
      'cat ../outside','ls escape/outside','cat note | sort','pwd || pwd','find . | sort | sort','ls\ncat note','cat "$(pwd)"',
      'head --follow note','wc --files0-from=note','git status','git diff --stat', 'touch ../outside','mkdir escape/new',
      'node script','npm test -- extra','find . -o -name x','find . -not','find . -name x && pwd']) {
      assert.deepEqual(decide(frame(cmd)).decision, reject, cmd);
    }
    for (const extra of [{Cwd:dir}, {cwd:'escape'},{workdir:dir},{Cwd:null},{Cwd:''},{env:{}},{args:[]}, {Unsandboxed:true}, {arbitrary:true}]) {
      const f=frame(query); Object.assign(f.toolCall.rawInput,extra); assert.deepEqual(decide(f).decision,reject);
    }
    const conflict = frame(query); Object.assign(conflict.toolCall, {args:{command:'pwd'}}); assert.deepEqual(decide(conflict).decision,reject);
    Object.assign(conflict.toolCall, {args:{cwd:'sub'}}); assert.deepEqual(decide(conflict).decision,reject);
    Object.assign(conflict.toolCall, {args:{command:query,cwd:'sub'}}); assert.deepEqual(decide(conflict).decision,reject);
    Object.assign(conflict.toolCall, {args:[]}); assert.deepEqual(decide(conflict).decision,reject);
    const duplicate=frame(query); duplicate.options[0]!.optionId='allow_once'; assert.equal(decide(duplicate).decision.outcome.outcome,'cancelled');
    const persistent=frame('pwd'); persistent.options.splice(1,1); assert.deepEqual(decide(persistent).decision,reject);
    for(const cmd of ['touch new','mkdir new','cp note new','mv note new','rm note','rmdir sub']) {
      const reply = decide(frame(cmd));
      assert.deepEqual(reply.decision,allowWrite ? allowed : reject,cmd);
      if (!allowWrite) assert.equal(reply.denied, 'write operation in read-only turn');
    }
  }
  linkSync(join(dir,'outside'),join(state.cwd,'alias'));
  assert.deepEqual(staticTerminalReply(frame('touch alias'), state).decision,reject);
});
