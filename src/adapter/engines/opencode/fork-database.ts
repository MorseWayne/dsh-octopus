import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { OPEN_CODE_VERSION, OpenCodeFailure } from '../../../core/opencode.ts';

const fileName = 'opencode.db';
const fileLimit = 64 * 1024 * 1024;
const invalid = (): never => { throw new OpenCodeFailure('opencode_session_mismatch'); };

async function regular(path: string, optional = false) {
  const st = await lstat(path).catch(error => {
    if (optional && error.code === 'ENOENT') return;
    throw error;
  });
  if (st && (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || st.size > fileLimit)) invalid();
  return st;
}

// Recover WAL only on a host-private, disposable copy. Never open the original
// with SQLite (even read-only SQLite can modify its shared-memory index).
async function copyDatabase(from: string, to: string, signal: AbortSignal) {
  const base = join(from, fileName);
  if (!(await regular(base))?.size || await regular(base + '-journal', true)) invalid();
  await regular(base + '-shm', true);
  await mkdir(to, { mode: 0o700 });
  let frames = 0;
  for (const suffix of ['', '-wal']) {
    signal.throwIfAborted();
    const path = base + suffix;
    if (suffix && !(await regular(path, true))?.size) continue;
    const file = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
    try {
      const st = await file.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size > fileLimit) invalid();
      const bytes = await file.readFile({ signal });
      if (bytes.length !== st.size) invalid();
      if (suffix) {
        // SQLite silently ignores a damaged WAL tail. Require every frame of
        // the current salt generation to be committed and recovered.
        if (bytes.length < 32) invalid();
        const page = bytes.readUInt32BE(8);
        if (page < 512 || page > 65536 || page & (page - 1) || (bytes.length - 32) % (page + 24)) invalid();
        for (let at = 32; at < bytes.length; at += page + 24) {
          if (!bytes.subarray(16, 24).equals(bytes.subarray(at + 8, at + 16))) break;
          frames++;
        }
        if (!frames) invalid();
      }
      await writeFile(join(to, fileName + suffix), bytes, { flag: 'wx', mode: 0o600, signal });
    } finally { await file.close(); }
  }
  return frames;
}

async function recovered(from: string, to: string, signal: AbortSignal) {
  const frames = await copyDatabase(from, to, signal);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(to, fileName));
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    const wal = db.prepare('PRAGMA wal_checkpoint(FULL)').get();
    if (wal?.busy !== 0 || (frames && (wal.log !== frames || wal.checkpointed !== frames)) ||
        db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') invalid();
    signal.throwIfAborted();
    return db;
  } catch (error) { db.close(); throw error; }
}

export async function blankSchema(from: string, to: string, signal: AbortSignal) {
  const db = await recovered(from, to, signal);
  try {
    for (const table of ['session_v2', 'session_message', 'session_part', 'credential', 'session_inbox', 'blob_ref']) {
      if (db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) invalid();
    }
  } finally { db.close(); }
  return join(to, fileName);
}

type Row = Record<string, SQLOutputValue>;
function insert(db: DatabaseSync, table: string, row: Row) {
  const columns = Object.keys(row);
  // A blank session/list can already have registered the synthetic project.
  const mode = table === 'project' ? 'INSERT OR REPLACE' : 'INSERT';
  db.prepare(mode + ' INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')')
    .run(...Object.values(row));
}

interface History {
  digest: string;
  last: string;
  user: string;
  thread: string;
  project: string;
}

function exactFields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function checkModel(value: unknown, model: string, variant: unknown) {
  if (!(exactFields(value, 'providerID', 'id') || exactFields(value, 'providerID', 'id', 'variant')) ||
      value.providerID !== 'opencode' || value.id !== model.split('/')[1] ||
      (value.variant !== undefined && (typeof value.variant !== 'string' || !value.variant)) ||
      (value.variant ?? 'default') !== (variant ?? 'default'))
    throw new OpenCodeFailure('opencode_model');
}

// The pinned 2.5.1 fork hook emits a constant notice. Its envelope alone
// cannot distinguish a genuine notice from an arbitrary pending instruction.
const forkNoticeHash = '6473dc137e879ad00bca75d54d1626e0c7b200d5f31d7ac34c8223dc82b1f79f';
function checkInbox(db: DatabaseSync, thread: string, child: boolean) {
  const denied = () => new OpenCodeFailure('opencode_denied');
  if (db.prepare('SELECT 1 FROM blob_ref LIMIT 1').get()) throw denied();
  const [notice, extra] = db.prepare('SELECT * FROM session_inbox LIMIT 2').all();
  if (!notice) return;
  if (!child || extra || notice.session_id !== thread || notice.id !== 'msg_fork_notice_' + thread ||
      notice.type !== 'synthetic' || notice.delivery !== 'steer' || notice.wake_on_restart !== 0 ||
      typeof notice.payload !== 'string') throw denied();
  const payload: unknown = JSON.parse(notice.payload);
  if (!exactFields(payload, 'text', 'description') || payload.description !== 'Fork notice' ||
      typeof payload.text !== 'string' || createHash('sha256').update(payload.text).digest('hex') !== forkNoticeHash)
    throw denied();
}

function checkAttachments(data: Record<string, unknown>) {
  for (const value of [data.files, data.attachments]) {
    if (value !== undefined && (!Array.isArray(value) || value.length)) throw new OpenCodeFailure('opencode_denied');
  }
}

// Only 2.5.1's materialized text conversation crosses the sandbox boundary.
// In particular the native projector copies permission and metadata verbatim
// on fork, so neither is present even in the intermediate parent session.
function project(db: DatabaseSync, out: DatabaseSync, thread: string, model: string, answerHash: string, signal: AbortSignal, parent?: History): History {
  for (const name of ['project', 'session_v2', 'session_message', 'session_part', 'session_inbox', 'blob_ref', 'event_sequence']) {
    if (db.prepare("SELECT type FROM pragma_table_list WHERE schema='main' AND name=?").get(name)?.type !== 'table') invalid();
  }
  const session = db.prepare(`SELECT id, project_id, slug, directory, version, model, time_created, time_updated,
    fork_session_id, fork_boundary, permission FROM session_v2 WHERE id=? AND parent_id IS NULL
    AND workspace_id IS NULL AND directory='/workspace'`).get(thread);
  if (!session || typeof session.project_id !== 'string' || typeof session.model !== 'string') return invalid();
  if (session.version !== OPEN_CODE_VERSION) throw new OpenCodeFailure('opencode_handshake');
  const selected = JSON.parse(session.model);
  if (selected.providerID !== 'opencode' || selected.id !== model.split('/')[1])
    throw new OpenCodeFailure('opencode_model');
  if (parent) {
    const boundary = JSON.parse(String(session.fork_boundary));
    if (session.fork_session_id !== parent.thread || session.permission != null || session.project_id !== parent.project ||
        boundary.type !== 'through' || boundary.messageID !== parent.last) invalid();
  }
  checkInbox(db, thread, !!parent);
  const project = db.prepare("SELECT id,worktree,time_created,time_updated FROM project WHERE id=? AND worktree IN ('/workspace','/')")
    .get(session.project_id);
  if (!project) return invalid();
  insert(out, 'project', { ...project, sandboxes: '[]' });
  insert(out, 'session_v2', { id: thread, project_id: session.project_id, slug: session.slug!, directory: '/workspace',
    version: session.version!, model: JSON.stringify({ providerID: selected.providerID, id: selected.id, variant: selected.variant }),
    time_created: session.time_created!, time_updated: session.time_updated! });
  const digest = createHash('sha256');
  let last = '', user = '', answer = '', count = 0, lastSeq = -1;
  const part = (type: unknown, data: Record<string, unknown>, final: boolean) => {
    checkAttachments(data);
    if (data.type !== undefined && data.type !== type) invalid();
    if (type === 'tool') {
      const state = data.state as Record<string, unknown> | undefined;
      if (state) checkAttachments(state);
      const content = state?.content;
      if (content !== undefined && (!Array.isArray(content) || content.some(item =>
        !exactFields(item, 'type', 'text') || item.type !== 'text' || typeof item.text !== 'string')))
        throw new OpenCodeFailure('opencode_denied');
    } else if (type !== 'text' && type !== 'reasoning') throw new OpenCodeFailure('opencode_denied');
    if (!final) return;
    if (type === 'text' && typeof data.text === 'string') answer += data.text;
    if (type !== 'text') answer = '';
  };
  for (const table of ['session_message', 'session_part']) {
    const items = table === 'session_message'
      ? 'SELECT id,session_id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? ORDER BY seq'
      : `SELECT p.message_id,p.session_id,p.ordinal,p.type,p.call_id,p.time_created,p.time_updated,p.data,m.seq
           FROM session_part p LEFT JOIN session_message m ON p.message_id=m.id AND p.session_id=m.session_id AND m.type='assistant'
           WHERE p.session_id=? ORDER BY m.seq,p.ordinal`;
    for (const row of db.prepare(items).iterate(thread)) {
      signal.throwIfAborted();
      if (++count > 32768 || !Number.isSafeInteger(row.seq) || typeof row.data !== 'string') return invalid();
      const data = JSON.parse(row.data);
      if (table === 'session_message') {
        if (typeof row.id !== 'string') return invalid();
        if (typeof row.seq !== 'number' || row.seq <= lastSeq) return invalid();
        lastSeq = row.seq;
        // Check control rows in sequence but keep the fork boundary, replay
        // IDs and history digest tied to the projected conversation.
        if (row.type === 'model-switched' || row.type === 'idle') {
          if (!exactFields(data, 'time', row.type === 'idle' ? 'outcome' : 'model') ||
              !exactFields(data.time, 'created') || !Number.isSafeInteger(data.time.created)) invalid();
          if (row.type === 'model-switched') checkModel(data.model, model, selected.variant);
          else if (data.outcome !== 'succeeded') invalid();
          continue;
        }
        checkAttachments(data);
        last = row.id;
        if (row.type === 'user') {
          if (data.content !== undefined) invalid();
          user = data.text?.trim() ? row.id : '';
          answer = '';
        } else if (row.type === 'assistant') {
          checkModel(data.model, model, selected.variant);
          if (!Number.isSafeInteger(data.time?.completed) || data.time.completed <= 0 || data.error !== undefined) invalid();
          answer = '';
          for (const item of data.content ?? []) part(item.type, item, true);
        } else invalid();
      } else part(row.type, data, row.message_id === last);
      // Native fork regenerates message IDs but preserves order and content.
      digest.update(JSON.stringify([row.seq, row.ordinal, row.type, row.call_id, data]));
      if (table === 'session_part') delete row.seq;
      insert(out, table, row);
    }
  }
  if (!user || !answer) throw new OpenCodeFailure('opencode_session_missing');
  if (createHash('sha256').update(answer.trim()).digest('hex') !== answerHash) invalid();
  // 2.5.1 reserves through the fork boundary in the durable event bus.
  // Keep that counter to prevent the next prompt reusing a message sequence.
  const seq = db.prepare('SELECT seq FROM event_sequence WHERE aggregate_id=?').get(thread)?.seq;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < lastSeq) return invalid();
  insert(out, 'event_sequence', { aggregate_id: thread, seq });
  const hash = digest.digest('hex');
  if (parent && hash !== parent.digest) invalid();
  return { digest: hash, last, user, thread, project: session.project_id };
}

export async function projectForkDatabase(from: string, scratch: string, schema: string, to: string, thread: string,
  model: string, answerHash: string, signal: AbortSignal, parent?: History) {
  const db = await recovered(from, scratch, signal);
  try {
    const target = join(to, fileName);
    await copyFile(schema, target, constants.COPYFILE_EXCL);
    const { DatabaseSync } = await import('node:sqlite');
    const out = new DatabaseSync(target);
    try {
      out.exec('BEGIN IMMEDIATE');
      const history = project(db, out, thread, model, answerHash, signal, parent);
      if (out.prepare('PRAGMA foreign_key_check').get()) invalid();
      out.exec('COMMIT');
      return history;
    } finally { out.close(); }
  } finally { db.close(); }
}
