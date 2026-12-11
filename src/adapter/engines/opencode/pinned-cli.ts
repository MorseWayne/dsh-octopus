import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';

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
