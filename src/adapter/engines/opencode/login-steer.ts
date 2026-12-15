import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { basename } from 'node:path';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { safeNativeText } from '../../../core/opencode-native-text.ts';
import { spawnOwnedProcess } from '../agy/acp/process-tree.ts';
import { assertTrustedDirectory, trustedFile } from './sandbox.ts';
import { fdPath } from './workspace.ts';

// OpenCode 2.5.1 rejects a second ACP prompt while the first is active. Its
// inbox requires the same /workspace location. Use a private, offline server
// for one inbox item, with no project files and no user text in argv.
const worker = String.raw`
import base64, http.client, json, os, secrets, select, subprocess, sys, time

password = secrets.token_urlsafe(32)
authorization = "Basic " + base64.b64encode(("opencode:"+password).encode()).decode("ascii")

server = subprocess.Popen(['/bin/opencode','serve','--stdio','--hostname','127.0.0.1','--port','4096'],
    env=dict(os.environ, OPENCODE_SERVER_PASSWORD=password),
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

def request(method, path, body=None):
    connection = http.client.HTTPConnection('127.0.0.1',4096,timeout=3)
    try:
        connection.request(method, path, json.dumps(body) if body is not None else None,
                           {'Content-Type':'application/json','Connection':'close','Authorization':authorization})
        reply = connection.getresponse()
        raw = reply.read(131073)
        if reply.status == 404 and method == 'GET':
            return None
        if reply.status in (204, 404) and method == 'DELETE':
            return
        if reply.status != 200 or len(raw) > 131072:
            raise ValueError()
        return json.loads(raw)['data']
    finally:
        connection.close()

def main():
    if json.loads(server.stdout.readline(4096)).get('url') != 'http://127.0.0.1:4096':
        return
    thread, mode, model, effort, mid = json.loads(sys.stdin.buffer.readline())
    base = '/api/session/' + thread
    info = request('GET',base)
    times = info.get('time',{})
    ref = info.get('model',{})
    if (info.get('id') != thread or info.get('agent') != mode or info.get('location') != {'directory':'/workspace'}
        or info.get('parentID') or info.get('permissions') or info.get('revert') or info.get('fork')
        or ref.get('providerID') != model.split('/',1)[0] or ref.get('id') != model.split('/',1)[1]
        or (ref.get('variant') or 'default') != effort or not times.get('busy')
        or times.get('idle',0) >= times['busy'] or request('GET',base+'/inbox') != []):
        print('inactive',flush=True)
        return
    print('ready',flush=True)
    raw = sys.stdin.buffer.readline()
    if not raw:
        return
    text = json.loads(raw)
    def delivered():
        item = request('GET',base+'/message/'+mid)
        return (item and item.get('type')=='user' and item.get('id')==mid and item.get('text')==text
                and not any(item.get(key) for key in ('files','skills','agents')))
    try:
        receipt = request('POST',base+'/prompt',{'id':mid,'text':text,'delivery':'steer','resume':False})
        if (receipt.get('id') != mid or receipt.get('sessionID') != thread or receipt.get('type') != 'user'
            or receipt.get('delivery') != 'steer' or receipt.get('payload',{}).get('text') != text):
            return
        deadline = time.monotonic()+20
        while not delivered() and time.monotonic() < deadline:
            if select.select([sys.stdin],[],[],0.15)[0]:
                break
    finally:
        # A late item must not be silently delivered on some future resume.
        if not delivered():
            request('DELETE',base+'/inbox/'+mid)
    if delivered():
        print('delivered',flush=True)
    elif request('GET',base+'/inbox') == []:
        print('inactive',flush=True)

try:
    main()
finally:
    server.terminate()
    server.wait(timeout=2)
`;

type SteerInput = {
  bwrap: string;
  args: readonly string[];
  cli: FileHandle;
  thread: string;
  mode: string;
  model: string;
  effort?: string;
  check(): void;
};

export async function steerLogin(input: SteerInput, text: string, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted || !/^ses_[a-zA-Z0-9_-]{1,150}$/.test(input.thread) ||
      !safeNativeText(text, 8000) || text.trimStart().startsWith('/')) return;
  const python = await trustedFile('/usr/bin/python3');
  const stdlib = '/usr/lib/' + basename(python);
  const lib = '/lib/x86_64-linux-gnu';
  const libs = await realpath(lib);
  await assertTrustedDirectory(stdlib, 0);
  await assertTrustedDirectory(libs, 0);
  const args = input.args.slice(0, input.args.lastIndexOf('--'));
  const network = args.indexOf('--share-net');
  const workspace = args.indexOf('/workspace');
  if (network < 0 || args[workspace - 2] !== '--ro-bind' || !args.includes('--unshare-all')) return;
  args.splice(workspace - 2, 3, '--dir', '/workspace');
  args.splice(network, 1);
  const chdir = args.indexOf('--chdir');
  if (chdir < 0) return;
  args.splice(chdir, 0, '--ro-bind', libs, lib, '--ro-bind', stdlib, stdlib, '--ro-bind', python, '/bin/python3');
  args.push('--', '/bin/python3', '-I', '-S', '-B', '-c', worker);

  // --file consumes its descriptor. Reopen the already verified, unlinked
  // inode at offset zero, never the configured executable path.
  await using cli = await open(fdPath(input.cli), 'r');
  if (signal.aborted) return;
  input.check();
  const { child, stop } = spawnOwnedProcess(input.bwrap, args, '/', {}, { useDelegation:false, pinnedFile:cli.fd });
  const id = 'msg_' + randomBytes(16).toString('hex');
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.stderr.resume();
  child.on('error', stop);
  child.stdin.on('error', () => {});
  const cancel = () => child.stdin.end();
  signal.addEventListener('abort', cancel, {once:true});
  const timer = setTimeout(stop, 32_000);
  let sent = false;
  try {
    child.stdin.write(JSON.stringify([input.thread,input.mode,input.model,input.effort ?? 'default',id]) + '\n');
    for await (const line of createInterface({input:child.stdout})) {
      if (line === 'inactive') return;
      if (line === 'ready' && !sent && !signal.aborted) {
        input.check();
        sent = true;
        child.stdin.write(JSON.stringify(text) + '\n');
      } else if (line === 'delivered' && sent) return id;
      else break;
    }
    if (sent) throw new Error('OpenCode steer delivery is unconfirmed. Check the active turn before retrying.');
    return;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    stop();
    await closed;
  }
}
