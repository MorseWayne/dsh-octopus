import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { OpenCodeFailure } from '../../core/opencode.ts';
import { isProtectedExternalReadPath } from '../engines/agy/runtime/permission-manager.ts';

const maxBytes = 1024 * 1024;
const invalid = (): never => { throw new OpenCodeFailure('opencode_image_file'); };

function readExact(fd: number, data: Buffer, offset: number, count: number) {
  if (readSync(fd, data, offset, count, offset) !== count) invalid();
}

// A narrow PNG subset. Bound the decoded rows before reading the body. Reject
// metadata, palettes, animation, unknown chunks and bytes after either stream.
function readPng(fd: number, size: number) {
  const header = Buffer.alloc(33);
  readExact(fd, header, 0, header.length);
  const width = header.readUInt32BE(16), height = header.readUInt32BE(20);
  const channels = header[25] === 2 ? 3 : header[25] === 6 ? 4 : 0;
  if (header.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
      !width || !height || width > 1024 || height > 1024 || !channels || header[24] !== 8 ||
      header.readUIntBE(26, 3) !== 0 || crc32(header.subarray(12, 29)) !== header.readUInt32BE(29)) invalid();
  const data = Buffer.alloc(size);
  header.copy(data);
  readExact(fd, data, header.length, size - header.length);
  const parts: Buffer[] = [];
  let pos = header.length;
  while (pos + 12 <= size) {
    const length = data.readUInt32BE(pos);
    const end = pos + 8 + length;
    if (end + 4 > size || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end)) invalid();
    const type = data.toString('latin1', pos + 4, pos + 8);
    if (type === 'IEND') {
      if (length || end + 4 !== size || !parts.length) invalid();
      const compressed = Buffer.concat(parts);
      const stride = 1 + width * channels;
      const rows = stride * height;
      // Node's synchronous overload doesn't narrow the result for info:true.
      const result = inflateSync(compressed, { info: true, maxOutputLength: rows }) as unknown as
        { buffer: Buffer; engine: { bytesWritten: number } };
      if (result.engine.bytesWritten !== compressed.length || result.buffer.length !== rows) invalid();
      for (let i = 0; i < rows; i += stride) if (result.buffer[i]! > 4) invalid();
      return data.toString('base64');
    }
    if (type !== 'IDAT' || parts.length >= 256) invalid();
    parts.push(data.subarray(pos + 8, end));
    pos = end + 4;
  }
  return invalid();
}

const fdPath = (fd: number) => '/proc/self/fd/' + fd;
function mount(fd: number) {
  return /^mnt_id:\s*(\d+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1] ?? invalid();
}

/** Pin each component before visiting the next. Even a racing special file
 * cannot open a device or block on a FIFO. Only the selected inode is read. */
export function selectOpenCodePng(root: string, selection: unknown, stateDir: string) {
  if (process.platform !== 'linux' || !isAbsolute(root) || !Array.isArray(selection) || selection.length !== 1) invalid();
  const path: unknown = (selection as unknown[])[0];
  if (typeof path !== 'string' || path.length > 1024 || !/\.png$/i.test(path)) return invalid();
  const parts = path.split('/');
  if (parts.length > 16 || parts.some(part => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part) ||
      part.endsWith(' ') || part === 'node_modules')) invalid();
  const target = join(root, path);
  const pin = 0x200000 /* Linux O_PATH */ | constants.O_NOFOLLOW;
  let identity: string | undefined;
  const inspect = (read: boolean) => {
    const descriptors: number[] = [];
    const open = (name: string, flags: number) => {
      const fd = openSync(name, flags);
      descriptors.push(fd);
      return fd;
    };
    try {
      if (realpathSync.native(root) !== root || isProtectedExternalReadPath(root, stateDir)) invalid();
      let fd = open(root, pin | constants.O_DIRECTORY);
      const sourceMount = mount(fd);
      const chain: string[] = [];
      let current = root;
      for (const part of parts) {
        const dir = fstatSync(fd, { bigint: true });
        if (!dir.isDirectory() || (dir.mode & 2n) || readlinkSync(fdPath(fd)) !== current || mount(fd) !== sourceMount) invalid();
        chain.push(String(dir.dev), String(dir.ino));
        current = join(current, part);
        fd = open(join(fdPath(fd), part), pin);
      }
      const file = fstatSync(fd, { bigint: true });
      if (!file.isFile() || file.nlink !== 1n || (file.mode & 2n) || file.uid !== BigInt(process.getuid!()) ||
          file.size < 58n || file.size > BigInt(maxBytes) || mount(fd) !== sourceMount ||
          readlinkSync(fdPath(fd)) !== target || isProtectedExternalReadPath(target, stateDir)) invalid();
      const storage = resolve(stateDir);
      if (target === storage || target.startsWith(storage + '/')) invalid();
      try {
        const real = realpathSync.native(storage);
        if (target === real || target.startsWith(real + '/')) invalid();
      } catch (error) {
        // The first admitted turn may create plugin storage.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') invalid();
      }
      const key = [...chain, sourceMount, file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join('/');
      identity ??= key;
      if (identity !== key) invalid();
      const size = Number(file.size);
      const data = read ? readPng(open(fdPath(fd), constants.O_RDONLY | constants.O_NONBLOCK), size) : undefined;
      return { size, data };
    } catch { return invalid(); }
    finally { for (const fd of descriptors.reverse()) closeSync(fd); }
  };
  const { size } = inspect(false);
  return {
    path, size,
    read() {
      const { data } = inspect(true);
      inspect(false);
      return data!;
    },
    recheck() { inspect(false); },
  };
}
