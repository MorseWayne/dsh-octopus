import { constants } from 'node:fs';
import { copyFile, open, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

// Official anomalyco/opencode v2.5.1, linux-x64 ELF (not the release archive).
export const OPENCODE_ELF_SHA256 = '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b';

/** Linux O_PATH pins the inode without opening a racing FIFO or device for I/O. */
export async function pinOpenCodeCli(command: string) {
  const file = await open(await realpath(command), 0x200000 | constants.O_NOFOLLOW);
  try {
    const st = await file.stat();
    if (!st.isFile() || !(st.mode & 0o111) || (st.mode & 0o6022) ||
        (st.uid !== 0 && st.uid !== process.getuid?.())) {
      throw new Error('OpenCode executable must be an ordinary executable owned by this user or root, without set-ID or group/world write bits');
    }
    // Never reopen `command`. Pass this exact fd to bwrap for its read-only bind.
    // A conventional group-writable ~/.opencode/bin then needs no chmod.
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

const fdPath = (file: FileHandle) => '/proc/self/fd/' + file.fd;

// A path or an ACP version string alone cannot authorize a recipient. The host
// supplies its independently verified 2.5.1 build digest at composition time.
async function fingerprint(file: FileHandle, command: string, digest: string) {
  const st = await file.stat({ bigint: true });
  if (!isAbsolute(command) || !/^[a-f0-9]{64}$/.test(digest) || st.size <= 0n || st.size > 512n * 1024n * 1024n)
    throw new Error('Invalid OpenCode build');
  return createHash('sha256').update(JSON.stringify([command, await realpath(fdPath(file)),
    String(st.dev), String(st.ino), String(st.ctimeNs), digest])).digest('hex');
}

export async function verifyDigest(file: FileHandle, expected: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of file.createReadStream({ autoClose: false, start: 0, ...(signal && { signal }) })) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('Unverified OpenCode build');
}

/** Cheap inventory check only. An execution still verifies the exact bytes. */
export async function openCodeCliFingerprint(command: string, digest: string) {
  const pinned = await pinOpenCodeCli(command);
  try { return await fingerprint(pinned, command, digest); }
  finally { await pinned.close(); }
}

export async function bindOpenCodeCli(command: string, digest: string) {
  const pinned = await pinOpenCodeCli(command);
  try {
    const binding = await fingerprint(pinned, command, digest);
    const reader = await open(fdPath(pinned), 'r');
    try { await verifyDigest(reader, digest); }
    finally { await reader.close(); }
    if (await fingerprint(pinned, command, digest) !== binding) throw new Error('OpenCode executable changed');
    return binding;
  } finally { await pinned.close(); }
}

/** O_PATH handles replacement, but cannot prevent writes through another open
 * descriptor. Hash and launch the same unlinked, private copy for named turns. */
export async function snapshotOpenCodeCli(command: string, digest: string, binding: string, temp: string, signal: AbortSignal) {
  const pinned = await pinOpenCodeCli(command);
  try {
    if (await fingerprint(pinned, command, digest) !== binding) throw new Error('OpenCode executable changed');
    const path = join(temp, 'opencode');
    await copyFile(fdPath(pinned), path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const copy = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await unlink(path);
      await copy.chmod(0o500);
      await verifyDigest(copy, digest, signal);
      return copy;
    } catch (error) { await copy.close(); throw error; }
  } finally { await pinned.close(); }
}
