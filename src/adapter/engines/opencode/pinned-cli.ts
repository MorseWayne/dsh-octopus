import { constants } from 'node:fs';
import { copyFile, open, realpath, unlink, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { OPEN_CODE_VERSION, openCodeBuilds, supportedOpenCodeVersion } from '../../../core/opencode.ts';

export const OPENCODE_ELF_SHA256 = openCodeBuilds[OPEN_CODE_VERSION];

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
// supplies its independently verified build digest at composition time.
async function fingerprint(file: FileHandle, command: string, digest: string) {
  const st = await file.stat({ bigint: true });
  if (!isAbsolute(command) || !/^[a-f0-9]{64}$/.test(digest) || st.size <= 0n || st.size > 512n * 1024n * 1024n)
    throw new Error('Invalid OpenCode build');
  return createHash('sha256').update(JSON.stringify([command, await realpath(fdPath(file)),
    String(st.dev), String(st.ino), String(st.ctimeNs), digest])).digest('hex');
}

// Short-lived cache for immutable, still-linked binaries (bindOpenCodeCli).
// Private unlinked execution snapshots (`snapshotOpenCodeCli`, nlink === 0n) always bypass
// this cache and stream-verify exact bytes before launch.
const VERIFIED_DIGEST_TTL_MS = 60_000;
const MAX_VERIFIED_DIGEST_ENTRIES = 16;
const verifiedDigests = new Map<string, number>();

async function binaryDigest(file: FileHandle, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of file.createReadStream({ autoClose: false, start: 0, ...(signal && { signal }) })) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyDigest(file: FileHandle, expected: string, signal?: AbortSignal) {
  let cacheKey: string | undefined;
  if (typeof file.stat === 'function') {
    try {
      const st = await file.stat({ bigint: true });
      if (st.isFile() && st.nlink >= 1n && !(st.mode & 0o022n) && st.size > 0n) {
        cacheKey = `${st.dev}:${st.ino}:${st.ctimeNs}:${st.size}:${expected}`;
        const expiresAt = verifiedDigests.get(cacheKey);
        if (expiresAt !== undefined && expiresAt > Date.now()) return;
        if (expiresAt !== undefined) verifiedDigests.delete(cacheKey);
      }
    } catch { /* fall through to full digest check */ }
  }
  if (await binaryDigest(file, signal) !== expected) throw new Error('Unverified OpenCode build');
  if (cacheKey) {
    if (verifiedDigests.size >= MAX_VERIFIED_DIGEST_ENTRIES) {
      const oldest = verifiedDigests.keys().next().value;
      if (oldest !== undefined) verifiedDigests.delete(oldest);
    }
    verifiedDigests.set(cacheKey, Date.now() + VERIFIED_DIGEST_TTL_MS);
  }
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
    const copy = await privateCopy(pinned, temp);
    try { await verifyDigest(copy, digest, signal); return copy; }
    catch (error) { await copy.close(); throw error; }
  } finally { await pinned.close(); }
}

async function privateCopy(pinned: FileHandle, temp: string, service = false) {
  const path = join(temp, service ? '.service-bin' : 'opencode');
  await copyFile(fdPath(pinned), path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  const copy = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // Direct execution via /proc/self/fd needs a linked executable on some
    // hosts. The service copy lives inside its private 0700 directory.
    if (!service) await unlink(path);
    await copy.chmod(0o500);
    return copy;
  } catch (error) { await copy.close(); throw error; }
}

// Identify the build from the exact bytes we will execute, before running any CLI code.
export async function snapshotServiceCli(command: string, temp: string, signal: AbortSignal) {
  await using pinned = await pinOpenCodeCli(command);
  const { size } = await pinned.stat();
  if (!isAbsolute(command) || size <= 0 || size > 512 * 1024 * 1024) throw new Error();
  const file = await privateCopy(pinned, temp, true);
  try {
    const digest = await binaryDigest(file, signal);
    const version = Object.entries(openCodeBuilds).find(([, expected]) => expected === digest)?.[0];
    if (!supportedOpenCodeVersion(version)) throw new Error('Unverified OpenCode build');
    return { file, version } as const;
  } catch (error) { await file.close(); throw error; }
}
