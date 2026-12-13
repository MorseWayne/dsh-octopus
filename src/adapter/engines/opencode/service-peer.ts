import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, opendir, readlink, stat, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Socket } from 'node:net';
import { OPEN_CODE_VERSION } from '../../../core/opencode.ts';
import { OPENCODE_ELF_SHA256, verifyDigest } from './pinned-cli.ts';

const loopback = '127.0.0.1';
const fdPath = (file: FileHandle) => '/proc/self/fd/' + file.fd;
const pin = 0x200000 /* Linux O_PATH */ | constants.O_NOFOLLOW;

function verify(ok: unknown): asserts ok {
  if (!ok) throw new Error('OpenCode service unavailable');
}

async function boundedRead(path: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    while (size <= limit) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
      size += bytesRead;
    }
    throw new Error('OpenCode service limit exceeded');
  } finally { await file.close(); }
}

// Walk from / using pinned directories. Neither a parent replacement nor a
// link in the XDG path may redirect the read. Never open a FIFO or device.
async function serviceFile(home: string, uid: number, signal: AbortSignal) {
  const root = (process.env.XDG_STATE_HOME || join(home, '.local/state')).replace(/\/+$/, '');
  verify(root.startsWith('/') && root.length < 4096 && !/[\0\r\n]/.test(root));
  const parts = root.slice(1).split('/');
  verify(parts.length <= 64 && parts.every(p => p && p !== '.' && p !== '..'));
  let directory = await open('/', pin | constants.O_DIRECTORY);
  try {
    for (const [index, part] of [...parts, 'opencode'].entries()) {
      signal.throwIfAborted();
      const parent = directory;
      directory = await open(fdPath(parent) + '/' + part, pin | constants.O_DIRECTORY);
      await parent.close();
      const st = await directory.stat();
      // Match the engine's trusted-directory rule for private trees under /tmp.
      const stickyTemp = index === 0 && part === 'tmp' && st.uid === 0 && (st.mode & 0o1000);
      verify(st.isDirectory() && (st.uid === 0 || st.uid === uid) && (stickyTemp || !(st.mode & 0o022)));
    }
    const dir = await directory.stat();
    verify(dir.uid === uid && (dir.mode & 0o7777) === 0o700);
    const file = await open(fdPath(directory) + '/service.json', pin);
    try {
      const st = await file.stat({ bigint: true });
      verify(st.isFile() && st.uid === BigInt(uid) && (st.mode & 0o7777n) === 0o600n &&
        st.nlink === 1n && st.size > 0n && st.size <= 4096n);
      const raw = await boundedRead(fdPath(file), 4096, signal);
      const after = await file.stat({ bigint: true });
      verify(st.ctimeNs === after.ctimeNs && st.size === BigInt(Buffer.byteLength(raw)));
      const { id, version, url, password, pid } = JSON.parse(raw);
      verify(typeof id === 'string' && id.length > 0 && id.length <= 128 && version === OPEN_CODE_VERSION &&
        Number.isSafeInteger(pid) && pid > 0 && pid <= 4194304 &&
        typeof password === 'string' && /^[A-Za-z0-9_-]{43}$/.test(password) &&
        typeof url === 'string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url));
      const port = Number(url.slice(url.lastIndexOf(':') + 1));
      verify(port <= 65535);
      return { id, pid: pid as number, port, password };
    } finally { await file.close(); }
  } finally { await directory.close(); }
}

const address = (port: number) => '0100007F:' + port.toString(16).padStart(4, '0').toUpperCase();

// Look for the *server* half of this exact established IPv4 connection,
// not a listening socket. An unaccepted connection has no usable inode yet.
async function checkPeer(proc: string, uid: number, port: number, socket: Socket, signal: AbortSignal) {
  verify(socket.localAddress === loopback && socket.remoteAddress === loopback &&
    socket.remotePort === port && socket.localPort);
  const server = address(port), client = address(socket.localPort);
  // OpenCode 2.5.1 may defer accept for about one second when the client
  // hasn't sent data. Wait locally; never probe with a partial HTTP request.
  for (const wait of [0, 20, 100, 1000, 400]) {
    if (wait) await delay(wait, undefined, { signal });
    const table = await boundedRead('/proc/net/tcp', 4 * 1024 * 1024, signal);
    let inode: string | undefined;
    for (const line of table.split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields[1] !== server || fields[2] !== client) continue;
      // Client connect can precede server accept. SYN_RECV without an inode
      // is only a reason to recheck, never evidence for sending credentials.
      verify(inode === undefined && fields[9] && /^\d+$/.test(fields[9]));
      verify(fields[3] === '01' || (fields[3] === '03' && fields[9] === '0'));
      inode = fields[9];
      if (inode !== '0') verify(fields[7] === String(uid));
    }
    if (!inode || inode === '0') continue;
    let count = 0;
    for await (const fd of await opendir(proc + '/fd')) {
      signal.throwIfAborted();
      verify(++count <= 4096 && /^\d+$/.test(fd.name));
      const target = await readlink(proc + '/fd/' + fd.name).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (target === 'socket:[' + inode + ']') return;
    }
    break;
  }
  throw new Error('OpenCode peer unavailable');
}

// Pin the process directory across catalog reads and any authorized POST. /proc/<pid>/exe refers to
// the running image, independent of PATH, user settings and a replaced binary.
export async function lockService(signal: AbortSignal) {
  signal.throwIfAborted();
  const uid = process.getuid?.();
  verify(process.platform === 'linux' && process.arch === 'x64' && uid !== undefined && uid === process.geteuid?.());
  const home = homedir();
  verify(home.startsWith('/') && home !== '/' && !/[\0\r\n]/.test(home));
  const { id, pid, port, password } = await serviceFile(home, uid, signal);
  const processDir = await open('/proc/' + pid, pin | constants.O_DIRECTORY);
  const proc = fdPath(processDir);
  try {
    const processStat = await processDir.stat();
    verify(processStat.uid === uid);
    const status = await boundedRead(proc + '/status', 65536, signal);
    const ids = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)$/m.exec(status);
    verify(ids && ids.slice(1).every(id => id === String(uid)));
    const exe = await open(proc + '/exe', constants.O_RDONLY);
    try {
      const image = await exe.stat({ bigint: true });
      verify(image.isFile() && (image.uid === 0n || image.uid === BigInt(uid)) && (image.mode & 0o111n) &&
        !(image.mode & 0o6022n) && image.size > 0n && image.size <= 512n * 1024n * 1024n);
      await verifyDigest(exe, OPENCODE_ELF_SHA256, signal);
      return {
        home, pid, port,
        // Compare across independent pins without retaining the service password.
        instance: createHash('sha256').update(JSON.stringify([uid, home, id, pid, port, password,
          processStat.dev, processStat.ino, String(image.dev), String(image.ino), String(image.ctimeNs)])).digest('hex'),
        async authorize(socket: Socket) {
          await checkPeer(proc, uid, port, socket, signal);
          const current = await stat(proc + '/exe', { bigint: true });
          verify((await processDir.stat()).uid === uid && current.ino === image.ino &&
            current.dev === image.dev && current.ctimeNs === image.ctimeNs);
          signal.throwIfAborted();
          verify(!socket.destroyed && socket.writable);
          return 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
        },
        checkOutput(json: string) {
          verify(!json.includes(password) && !json.includes(Buffer.from('opencode:' + password).toString('base64')) &&
            !json.includes(Buffer.from(password).toString('base64').replace(/=+$/, '')));
        },
        close: () => processDir.close(),
      };
    } finally { await exe.close(); }
  } catch (error) { await processDir.close(); throw error; }
}
