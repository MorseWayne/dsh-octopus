import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { loginModel } from '../../../core/opencode-login.ts';
import { catalogId } from '../../../core/opencode-providers.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(256);
const binding = z.strictObject({
  run: z.string().regex(/^lar-[a-f0-9]{12}$/), owner: id, turn: z.number().int().positive(), thread: id,
  model: id.refine(loginModel), integration: id.refine(catalogId), write: z.boolean(),
  effort: z.string().max(48).optional(),
  directFiles: z.array(z.tuple([z.string().max(1212),digest])).max(4096).optional(),
  mode: z.string().regex(/^octopus-(read|edit)-[a-f0-9]{24}$/),
  workspace: z.strictObject({ path: z.string().startsWith('/'), dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) }),
  data: z.string().startsWith('/'),
  history: z.strictObject({ digest, count: z.number().int().positive().lte(2000), replay: digest, output: z.union([digest,z.literal('')]) }),
});
export const loginBindingLimit = 512;
const document = z.strictObject({ version: z.literal(1), command: digest, threads: z.array(binding).max(loginBindingLimit) });
type Stored = z.infer<typeof binding>;
export type LoginBinding = Omit<Stored,'workspace'> & { workspace: { path: string; dev: bigint; ino: bigint } };
const maxBytes = 4 * 1024 * 1024;
const fingerprint = (command:string) => createHash('sha256').update(command).digest('hex');

// Persist only host binding metadata and history digests. A restored binding
// still needs a live login, matching owner, directory identity and ACP replay.
export function loginBindings(stateDir: string) {
  const file = join(stateDir, 'opencode-threads.json');
  const safe = () => {
    const dir = lstatSync(stateDir);
    return dir.isDirectory() && dir.uid === process.getuid?.() && !(dir.mode & 0o022) && realpathSync.native(stateDir) === stateDir;
  };
  return {
    read(command: string) {
      try {
        if (!safe()) return;
        const fd = openSync(file, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > maxBytes) return;
          const saved = document.parse(JSON.parse(readFileSync(fd,'utf8')));
          if (saved.command !== fingerprint(command)) return;
          const result = new Map<string,LoginBinding>();
          const threads = new Set<string>();
          for (const row of saved.threads) {
            if (result.has(row.run) || threads.has(row.thread) || row.write !== row.mode.startsWith('octopus-edit-')) return;
            const { path, dev, ino } = row.workspace;
            result.set(row.run, { ...row, workspace: { path, dev: BigInt(dev), ino: BigInt(ino) } });
            threads.add(row.thread);
          }
          return result;
        } finally { closeSync(fd); }
      } catch { return; }
    },
    save(command: string, threads: Map<string,LoginBinding>) {
      const temp = file + '.' + randomUUID();
      try {
        mkdirSync(stateDir, { recursive:true, mode:0o700 });
        if (!safe()) return;
        const json = JSON.stringify({ version:1, command:fingerprint(command), threads:[...threads.values()] },
          (_, value) => typeof value === 'bigint' ? value.toString() : value);
        if (Buffer.byteLength(json) > maxBytes) return;
        writeFileSync(temp, json, {flag:'wx',mode:0o600});
        renameSync(temp,file);
      } catch {
        try { unlinkSync(temp); } catch { /* No temporary file. */ }
      }
    },
    clear() {
      try { if (safe()) unlinkSync(file); } catch { /* No usable bindings. */ }
    },
  };
}
