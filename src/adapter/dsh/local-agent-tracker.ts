import { sameBinding, type SessionBinding, type ResumeBlock } from './session-binding.ts';
import type { WorkspaceSessionWork } from './workspace-session-work.ts';
import {
  acceptInput, addInput, encodeDelivery, endInput, MAX_QUEUE_CHARS, recoveryInputs, restoreDelivery, UNKNOWN_DELIVERY,
  type DeliveryInput, type InputContent, type RunDelivery,
} from './local-agent-delivery.ts';
import { runTelemetry, turnTelemetry, type LocalAgentRunTelemetry } from '../../core/local-agent-telemetry.ts';
import { nativeDescriptor, type NativeDescriptor } from './native-cleanup.ts';
import { readRouteDecision, type RouteDecision } from '../../core/route-decision.ts';
import type { ManualHost } from './manual-merge.ts';
import { checkoutRecoveryCheck } from './worktree/force-remove.ts';
import { inspectOrDiscardSession } from './worktree/session-delete.ts';
import { sessionSummary, type ForceDeleteAction, type ForceDeleteItem, type SessionBatchResult, type SessionBatchSkipReason, type SessionSummary } from '../../core/agent-sessions.ts';
import { assessLocalDelivery, type LocalPendingQuestion, type LocalTurnReceipt } from '../../core/local-turn-receipt.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, existsSync, readFileSync, mkdirSync, writeFileSync, rmSync, openSync, closeSync, fstatSync, readdirSync, constants } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { DelegatedContextSummary } from '../../core/delegation-context.ts';
import type { RoleMemoryMode } from '../../core/role-profiles.ts';
import { extractMemoryCandidates, normalizeMemoryCandidates } from '../../core/memory-candidates.ts';
import {
  canClearSettledRun, compareLocalAgentRuns, visibleInSession, finalWorktreeReceipt, currentStorageOwner, type WorktreeOwnerSelection,
  canResumeLocalAgentRun,
  isWorktreeClosedForResume, pendingPublication, hasPublicationJournal, hasCheckoutBackups,
  isEmptyCleanedWorktree,
  hasOutstandingLocalAgentWork,
  isLocalAgentRunInWorkingSet,
  isLocalAgentRunLive,
  validateLocalAgentImages,
  validateLocalAgentImageRef,
  MAX_LOCAL_AGENT_IMAGE_BYTES,
  type LocalAgentImageAttachment,
  safeSlice,
  truncateRunText,
  type LocalAgentQueuedPrompt,
  type LocalAgentRunEvent,
  type LocalAgentRunEventKind,
  type LocalAgentRunPhase,
  type LocalAgentRunReviewInfo,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
  type LocalAgentWorktreeInfo,
} from '../../core/local-agent-runs.ts';
import type { LocalAgentId } from '../../core/local-agents.ts';
import { LocalAgentTurnHistory, persistenceWarning, type LocalAgentTurnResult, type StoredTurn } from './local-agent-turn-history.ts';
import { LocalAgentRunStore, type NativeOperation, type RetainedResource, type StoredRun } from './local-agent-run-store.ts';

const MAX_RETAINED_RUNS = 40;
const MAX_QUEUED_PROMPTS_PER_RUN = 20;
const MAX_EVENTS_PER_RUN = 60;
const MAX_TRANSCRIPT_ITEMS = 240;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_RESPONSE_CHARS = 16 * 1024; // UI detail only; never used for turn results.
const MAX_RESPONSE_PREVIEW_CHARS = 1200;
const MAX_THINKING_CHARS = 4 * 1024;
const MAX_TOOL_TITLE_CHARS = 240;
const MAX_TOOL_SUMMARY_CHARS = 512;
const MAX_TOOL_COMMAND_CHARS = 2 * 1024;
const MAX_TOOL_INPUT_CHARS = 2 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 3 * 1024;
const MAX_EVENT_SUMMARY_CHARS = 180;
const MAX_EVENT_DETAIL_CHARS = 500;
const PERSIST_DEBOUNCE_MS = 750;
const STREAM_NOTIFY_THROTTLE_MS = 80;

interface MutableRunRecord {
  binding?: SessionBinding;
  ownerDeleted?: boolean;
  delivery: RunDelivery;
  pendingContext?: { summary: DelegatedContextSummary; title: string };
  priorTelemetry?: LocalAgentRunTelemetry;
  snapshot: LocalAgentRunSnapshot;
  history: LocalAgentTurnHistory;
  transcript: LocalAgentTranscriptItem[];
  deferred?: { store: LocalAgentRunStore; file: string };
  transcriptIndexById?: Map<string, number>;
  prompt?: string;
  response?: string;
  latestDeliveredCorrection?: string;
  nextSeq: number;
  cancelling?: boolean;
  cancel?: ((reason?: string) => void) | undefined;
}

export interface ForceForget {
  cancelAndWait(runId: string, turn: number): Promise<boolean>;
  removeWorktree(run: LocalAgentRunSnapshot, forgotten: (id: string) => boolean): Promise<{ removed: boolean }>;
}

type ForgetCandidate = {
  run: LocalAgentRunSnapshot;
  turn: number;
  hot: boolean;
  root: string | undefined;
};

// A null entry forgets the run. Absent keys keep their current snapshot.
type SessionEdits = Map<string, StoredRun | null>;

export interface StartTrackedRunInput extends InputContent {
  nativeStorage?: 'shared' | 'isolated';
  requireTaskReport?: boolean;
  sessionId?: string;
  callId?: string;
  background: boolean;
  category: string;
  profileId?: string;
  profileRevision?: number;
  memoryMode?: RoleMemoryMode;
  memoryToolNames?: string[];
  description: string;
  delegatedContext?: DelegatedContextSummary;
  images?: LocalAgentImageAttachment[];
  readOnly: boolean;
  readPaths?: string[];
  cwd?: string;
  cwdIdentity?: string;
  worktree?: LocalAgentWorktreeInfo;
  deliveryGroup?: string;
  verification?: LocalAgentRunSnapshot['verification'];
  notifyCoordinator?: boolean;
  inspectsRunId?: string;
  handoffFromRunId?: string;
  agent?: LocalAgentId;
  agentLabel?: string;
  accountId?: string;
  routeSummary?: string;
  routeDecision?: RouteDecision;
  evidence?: LocalAgentRunSnapshot['evidence'];
  model?: string;
  effort?: string | null;
  cliModel?: string;
  cliEffort?: string;
}

export interface LocalAgentTrackerChange {
  type: 'upsert' | 'delete';
  runId: string;
  sessionId?: string;
  batch?: readonly LocalAgentTrackerChange[];
}

export interface LocalAgentTrackerOptions {
  storagePath?: string;
  onRunSettled?: (snapshot: LocalAgentRunSnapshot) => void;
  onRunEvicted?: (snapshot: LocalAgentRunSnapshot) => void;
}

function normalizedLength(text: string): number {
  let crlf = 0;
  let idx = text.indexOf('\r\n');
  while (idx !== -1) {
    crlf++;
    idx = text.indexOf('\r\n', idx + 2);
  }
  return text.length - crlf;
}

function clipBounded(text: string, limit: number): string {
  // Even all-CRLF input needs at most two code units per normalized character.
  // Do not normalize a multi-megabyte CLI reply just to produce its UI prefix.
  const normalized = text.slice(0, 2 * (limit + 1)).replace(/\r\n/g, '\n');
  if (normalized.length <= limit) return normalized;
  // Detach the preview: V8 substring slices can keep a huge source buffer alive
  // in the transcript even after its turn result was offloaded or expired.
  const prefix = Buffer.from(safeSlice(normalized, limit), 'utf16le').toString('utf16le');
  return `${prefix}\n… (truncated)`;
}

function deepCloneJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value)) as T;
    } catch {
      return value;
    }
  }
}

function recordUsage(rec: MutableRunRecord, usage: Record<string, unknown>) {
  const snapshot = rec.snapshot;
  const turn = snapshot.turns ?? 1;
  const latest = turnTelemetry(snapshot.agent, turn, usage, snapshot.telemetry?.latest);
  if (!latest) return;
  snapshot.telemetry = runTelemetry(rec.priorTelemetry, turn, latest)!;
}

function settleTranscriptItems(transcript: LocalAgentTranscriptItem[], phase: 'completed' | 'failed' | 'killed'): void {
  for (const entry of transcript) {
    if ((entry.kind === 'message' || entry.kind === 'thinking') && entry.streaming) {
      entry.streaming = false;
    } else if (entry.kind === 'tool' && entry.status === 'running') {
      entry.status = phase === 'completed' ? 'completed' : 'failed';
    }
  }
}

export class LocalAgentRunTracker {
  private workspace?: WorkspaceSessionWork;

  private recoveryCheck = checkoutRecoveryCheck();

  bindSessions(sessions: WorkspaceSessionWork, worktreeBaseDir?: string) {
    this.workspace = sessions;
    if (worktreeBaseDir) this.recoveryCheck = checkoutRecoveryCheck(worktreeBaseDir);
  }

  hasCheckoutRecovery(tree: LocalAgentWorktreeInfo) {
    return tree.agentMerge?.cleanup === 'partial' || this.recoveryCheck(tree);
  }

  private ownerBlock(rec: Pick<StoredRun, 'binding' | 'ownerDeleted' | 'snapshot'>): ResumeBlock | undefined {
    if (rec.ownerDeleted) return 'owner_deleted';
    const id = rec.snapshot.sessionId;
    if (!id || !this.workspace) return;
    const problem = this.workspace.bindings.check(id, rec.binding);
    return problem ?? (this.workspace.blocked(id) ? 'owner_stopped' : undefined);
  }

  private view(rec: MutableRunRecord, detail: boolean, omitEvents = false) {
    const snapshot = cloneSnapshot(rec, detail, omitEvents);
    const problem = this.ownerBlock(rec);
    if (problem) {
      snapshot.canResume = false;
      snapshot.resumeBlocked = problem;
    }
    return snapshot;
  }

  checkWriteOwner(runId: string, current: SessionBinding | undefined) {
    const rec = this.records.get(runId) ?? this.store?.readSession(runId);
    if (!rec || rec.ownerDeleted || (rec.binding && (!current || !sameBinding(rec.binding, current))) ||
        (!rec.binding && current && this.workspace)) throw new Error('target_write_denied');
  }

  private readonly records = new Map<string, MutableRunRecord>();
  private readonly imagePins = new Map<string, Map<string, number>>();
  private readonly listeners = new Set<(change: LocalAgentTrackerChange) => void>();
  private readonly pendingNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly storagePath: string | undefined;
  private readonly onRunSettled: ((snapshot: LocalAgentRunSnapshot) => void) | undefined;
  private readonly onRunEvicted: ((snapshot: LocalAgentRunSnapshot) => void) | undefined;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private persistPromise: Promise<void> | undefined;
  private disposed = false;
  private readonly store?: LocalAgentRunStore;
  private readonly dirty = new Set<string>();
  private readonly inFlightDirty = new Set<string>();
  private readonly pendingImagePrunes = new Set<string>();
  private readonly retryTurns = new Set<string>();
  private loadFailed = false;
  private indexWarning: string | undefined;

  constructor(options?: LocalAgentTrackerOptions) {
    this.onRunSettled = options?.onRunSettled;
    this.onRunEvicted = options?.onRunEvicted;
    if (options?.storagePath) {
      this.storagePath = options.storagePath;
      this.recoveryCheck = checkoutRecoveryCheck(join(dirname(options.storagePath), 'worktrees'));
      this.store = new LocalAgentRunStore(options.storagePath);
      this.loadFromDisk();
    }
  }

  private imagePath(runId: string, imageId: string, mimeType: string): string {
    if (!/^lar-[a-f0-9]{12}$/.test(runId) || !/^[a-f0-9]{32}$/.test(imageId)) throw new Error('invalid_image_id');
    const ext: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
    if (!this.storagePath || !ext[mimeType]) throw new Error('image_storage_unavailable');
    const root = resolve(dirname(this.storagePath), 'images');
    const path = resolve(root, runId, `${imageId}.${ext[mimeType]}`);
    if (!path.startsWith(root + sep)) throw new Error('invalid_image_id');
    return path;
  }

  storeImages(runId: string, images: readonly LocalAgentImageAttachment[]): LocalAgentImageAttachment[] {
    const created: string[] = [];
    try { return images.map(image => {
      if (!image.dataBase64 || image.localPath) {
        const ref = validateLocalAgentImageRef(image);
        if (!ref || !existsSync(this.imagePath(runId, ref.id!, ref.mimeType)) || (image.localPath && image.localPath !== this.imagePath(runId, ref.id!, ref.mimeType))) throw new Error('image_not_found');
        return ref;
      }
      const validated = validateLocalAgentImages([image])[0]!;
      const id = randomUUID().replaceAll('-', '');
      const path = this.imagePath(runId, id, validated.mimeType);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, Buffer.from(validated.dataBase64!, 'base64'), { mode: 0o600, flag: 'wx' });
      created.push(path);
      const { dataBase64: _data, localPath: _path, ...meta } = validated;
      return { ...meta, id };
    }); } catch (error) { for (const path of created) { try { rmSync(path, { force: true }); } catch { /* retain original error */ } } throw error; }
  }

  resolveImages(runId: string, refs: readonly LocalAgentImageAttachment[], inline = true): LocalAgentImageAttachment[] {
    return refs.map(image => {
      const ref = validateLocalAgentImageRef(image);
      if (!ref) throw new Error('invalid_image_id');
      const localPath = this.imagePath(runId, ref.id!, ref.mimeType);
      if (inline) return { ...ref, localPath, dataBase64: this.readImageFile(localPath).toString('base64') };
      const fd = openSync(localPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { const stat = fstatSync(fd); if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_LOCAL_AGENT_IMAGE_BYTES) throw new Error('invalid_image_file'); } finally { closeSync(fd); }
      return { ...ref, localPath };
    });
  }

  private readImageFile(path: string): Buffer {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_LOCAL_AGENT_IMAGE_BYTES) throw new Error('invalid_image_file');
      return readFileSync(fd);
    } finally { closeSync(fd); }
  }

  readImage(runId: string, imageId: string): { data: Buffer; mimeType: string } | undefined {
    if (!/^lar-[a-f0-9]{12}$/.test(runId) || !/^[a-f0-9]{32}$/.test(imageId)) throw new Error('invalid_image_id');
    const rec = this.records.get(runId);
    if (!rec) return undefined;
    const images = [...rec.transcript.flatMap(item => item.kind === 'user' ? item.images ?? [] : []), ...(rec.snapshot.queuedPrompts ?? []).flatMap(item => item.images ?? [])];
    const ref = images.find(image => image.id === imageId);
    if (!ref) return undefined;
    try { return { data: this.readImageFile(this.imagePath(runId, imageId, ref.mimeType)), mimeType: ref.mimeType }; } catch { return undefined; }
  }

  private deleteImages(runId: string): void {
    if (!this.storagePath || !/^lar-[a-f0-9]{12}$/.test(runId)) return;
    const root = join(dirname(this.storagePath), 'images');
    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
      rmSync(join(root, runId), { recursive: true, force: true });
  }

  pinImages(runId: string, images: readonly LocalAgentImageAttachment[]): () => void {
    const ids = images.map(image => validateLocalAgentImageRef(image)?.id).filter((id): id is string => !!id);
    const pins = this.imagePins.get(runId) ?? new Map<string, number>();
    this.imagePins.set(runId, pins);
    for (const id of ids) pins.set(id, (pins.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of ids) { const count = pins.get(id) ?? 0; if (count <= 1) pins.delete(id); else pins.set(id, count - 1); }
      if (!pins.size) this.imagePins.delete(runId);
      if (this.dirty.has(runId) || this.pendingImagePrunes.has(runId)) {
        this.pendingImagePrunes.add(runId);
        this.schedulePersist(runId, true);
      } else this.pruneImages(runId);
    };
  }

  private pruneImages(runId: string): void {
    const rec = this.records.get(runId);
    if (!rec || !this.storagePath || !/^lar-[a-f0-9]{12}$/.test(runId)) return;
    const ids = new Set([...rec.transcript.flatMap(item => item.kind === 'user' ? item.images ?? [] : []), ...(rec.snapshot.queuedPrompts ?? []).flatMap(item => item.images ?? [])].map(item => item.id));
    for (const id of this.imagePins.get(runId)?.keys() ?? []) ids.add(id);
    const dir = join(dirname(this.storagePath), 'images', runId);
    try {
      if (!lstatSync(dirname(dir), { throwIfNoEntry: false })?.isDirectory() ||
          !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
      for (const name of readdirSync(dir)) { const match = /^([a-f0-9]{32})\.(png|jpg|gif|webp)$/.exec(name); if (match && !ids.has(match[1])) rmSync(join(dir, name), { force: true }); }
    } catch { /* Cleanup is best effort. */ }
  }

  subscribe(listener: (change: LocalAgentTrackerChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(change: LocalAgentTrackerChange, immediate = false): void {
    if (immediate) {
      const existing = this.pendingNotifyTimers.get(change.runId);
      if (existing) {
        clearTimeout(existing);
        this.pendingNotifyTimers.delete(change.runId);
      }
      this.dispatchChange(change);
      return;
    }
    if (this.pendingNotifyTimers.has(change.runId)) return;
    const timer = setTimeout(() => {
      this.pendingNotifyTimers.delete(change.runId);
      this.dispatchChange(change);
    }, STREAM_NOTIFY_THROTTLE_MS);
    timer.unref();
    this.pendingNotifyTimers.set(change.runId, timer);
  }

  private dispatchChange(change: LocalAgentTrackerChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch { /* subscriber errors must not break tracker */ }
    }
  }

  private schedulePersist(runId: string, immediate = false): void {
    if (!this.store || this.disposed) return;
    this.dirty.add(runId);
    if (immediate) {
      this.flushToDisk();
      return;
    }
    this.armPersistTimer();
  }

  private armPersistTimer(): void {
    if (this.disposed || this.loadFailed || this.persistTimer || this.persistPromise) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistPromise = this.flushToDiskAsync().finally(() => {
        this.persistPromise = undefined;
        if (this.dirty.size) this.armPersistTimer();
      });
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref();
  }

  private async flushToDiskAsync(): Promise<void> {
    if (!this.store || this.loadFailed) return;
    for (const id of this.retryTurns) {
      const history = this.records.get(id)?.history;
      if (history?.retryPendingWrites()) this.dirty.add(id);
      if (!history?.hasPendingWrites()) this.retryTurns.delete(id);
    }
    if (!this.dirty.size) return;
    const batch = new Set(this.dirty);
    this.dirty.clear();
    for (const id of batch) this.inFlightDirty.add(id);
    try {
      const { superseded, cleanup } = await this.store.commitAsync(batch, id => {
        const rec = this.records.get(id);
        if (rec?.history.hasPendingWrites()) this.retryTurns.add(id);
        return rec && storedRun(rec);
      });
      if (superseded) {
        // A failed commit or eviction can supersede unrelated streaming writes.
        for (const id of this.inFlightDirty) this.dirty.add(id);
      } else {
        for (const id of batch) {
          const rec = this.records.get(id);
          const pruneImages = this.pendingImagePrunes.delete(id);
          if (rec) {
            rec.history.discardExpired();
            if (pruneImages) this.pruneImages(id);
          } else {
            try { this.deleteImages(id); } catch { /* Cleanup is best effort. */ }
          }
        }
        this.indexWarning = undefined;
        for (const id of batch) this.inFlightDirty.delete(id);
        await cleanup;
      }
    } catch (err) {
      for (const id of this.inFlightDirty) this.dirty.add(id);
      const warning = persistenceWarning('Could not persist the run index', err);
      if (warning !== this.indexWarning) console.warn(warning);
      this.indexWarning = warning;
    } finally {
      for (const id of batch) this.inFlightDirty.delete(id);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    try {
      await this.persistPromise;
    } finally {
      this.flushToDisk();
    }
  }

  flushToDisk(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.store || this.loadFailed) return;
    for (const id of this.inFlightDirty) this.dirty.add(id);
    for (const id of this.retryTurns) {
      const history = this.records.get(id)?.history;
      if (history?.retryPendingWrites()) this.dirty.add(id);
      if (!history?.hasPendingWrites()) this.retryTurns.delete(id);
    }
    if (!this.dirty.size) return;
    try {
      this.commitPending();
    } catch (err) {
      const warning = persistenceWarning('Could not persist the run index', err);
      if (warning !== this.indexWarning) console.warn(warning);
      this.indexWarning = warning;
    }
  }

  // Include uncommitted runs (including a retried legacy migration) in the
  // same manifest. Only publish staged session edits after the rename succeeds.
  private commitPending(edits?: SessionEdits, keep: RetainedResource[] = []): number {
    const dirty = new Set([...this.dirty, ...this.inFlightDirty, ...(edits?.keys() ?? [])]);
    const freed = this.store?.commit(dirty, id => {
      const edit = edits?.get(id);
      if (edit === null) return undefined;
      const rec = this.records.get(id);
      if (!rec) {
        if (!edit) return;
        const delivery = restoreDelivery(edit.delivery, edit.snapshot, edit.snapshot);
        return { ...edit, delivery: encodeDelivery(delivery, edit.snapshot) };
      }
      if (rec.history.hasPendingWrites()) this.retryTurns.add(id);
      const staged = edit ? { ...rec, snapshot: edit.snapshot } : rec;
      return storedRun(staged);
    }, 'preserve', keep);
    let freedBytes = 0;
    for (const id of dirty) {
      this.inFlightDirty.delete(id);
      const pruneImages = this.pendingImagePrunes.delete(id);
      const edit = edits?.get(id);
      if (edit === null) {
        this.records.delete(id);
        freedBytes += freed?.get(id) ?? 0;
      }
      const rec = this.records.get(id);
      if (rec) {
        if (edit) rec.snapshot = edit.snapshot;
        rec.history.discardExpired();
        if (pruneImages) this.pruneImages(id);
      } else if (!edit) {
        this.retryTurns.delete(id);
        try { this.deleteImages(id); } catch { /* Cleanup is best effort. */ }
      }
    }
    this.dirty.clear();
    this.indexWarning = undefined;
    return freedBytes;
  }

  assertRunPersisted(runId: string): void {
    if (this.dirty.has(runId) || this.inFlightDirty.has(runId)) this.flushToDisk();
    if (this.loadFailed || this.dirty.has(runId)) throw new Error('receipt_persistence_failed');
  }

  private loadFromDisk(): void {
    if (!this.store) return;
    try {
      const parsed = this.store.load();
      const now = Date.now();
      for (const { snapshot: item, turnIndex, delivery, binding, ownerDeleted, transcriptBlock } of parsed.runs) {
        if (!item || typeof item !== 'object' || typeof item.runId !== 'string' || !item.runId) continue;
        if (item.turns !== undefined && (!Number.isSafeInteger(item.turns) || item.turns < 1)) continue;
        const cleanRefs = (images: LocalAgentImageAttachment[] | undefined) => (Array.isArray(images) ? images.map(validateLocalAgentImageRef).filter((image): image is LocalAgentImageAttachment => !!image) : []);
        let transcript: LocalAgentTranscriptItem[] = Array.isArray(item.transcript)
          ? item.transcript.map(entry => entry.kind === 'user' ? { ...entry, images: cleanRefs(entry.images) } : { ...entry })
          : [];
        const events: LocalAgentRunEvent[] = Array.isArray(item.events)
          ? item.events.map(e => ({ ...e }))
          : [];
        const wasLive = isLocalAgentRunLive(item.phase);
        if (wasLive && transcriptBlock) transcript = this.store.restoreTranscript(item.runId, transcriptBlock, transcript);
        const history = new LocalAgentTurnHistory(item.runId, this.storagePath, turnIndex, this.store.storage(item.runId));
        const cancelled = wasLive && item.cancelRequested === true;
        const archived = wasLive && parsed.version !== 1 ? history.recoverCommitted(item.turns ?? 1) : undefined;
        const committed = cancelled && !(archived?.status === 'killed' && archived.receipt?.source === 'host_cancel')
          ? undefined : archived;
        const phase = committed?.status ?? (wasLive ? 'killed' : item.phase);
        const restartDetail = committed ? `Recovered ${committed.status} turn after restart`
          : cancelled ? 'Cancellation requested before DSH restart' : 'Interrupted by DSH restart';
        const receipt: LocalTurnReceipt | undefined = wasLive
          ? committed ? committed.receipt : { source: cancelled ? 'host_cancel' : 'host_restart', delivery: 'missing',
            acceptance: item.requireTaskReport ? 'incomplete' : 'not_requested', sideEffects: 'unknown' }
          : item.receipt;
        if (wasLive) {
          if (!committed) history.save({
            runId: item.runId, turn: item.turns ?? 1, status: 'killed', error: restartDetail,
            ...(item.turnCallId ? { callId: item.turnCallId } : {}), ...(receipt ? { receipt } : {}),
            ...(item.evidence ? { evidence: item.evidence } : {}),
            ...(item.telemetry && { telemetry: item.telemetry }),
          });
          settleTranscriptItems(transcript, committed?.status ?? 'killed');
          transcript.push({
            id: `phase-restart-${now}`,
            kind: 'status',
            at: now,
            title: restartDetail,
            tone: committed?.status === 'completed' ? 'success' : 'warning',
          });
        }
        const nextSeq = events.reduce((max, e) => Math.max(max, typeof e.seq === 'number' ? e.seq + 1 : 1), 1);
        const snapshot: LocalAgentRunSnapshot = {
          ...item,
          ...(receipt ? { receipt } : {}),
          ...(wasLive && item.queuedPrompts?.length ? { queuePaused: true } : {}),
          phase,
          ...(wasLive ? {
            phaseDetail: restartDetail,
            finishedAt: item.updatedAt || now,
            durationMs: Math.max(0, (item.updatedAt || now) - (item.startedAt || now)),
          } : {}),
          events,
          canCancel: false,
          canResume: canResumeLocalAgentRun({
            phase,
            ...(item.threadId ? { threadId: item.threadId } : {}),
            ...(item.agent ? { agent: item.agent } : {}),
            ...(item.worktree ? { worktree: item.worktree } : {}),
          }),
        };
        delete snapshot.cancelRequested;
        delete snapshot.transcript;
        if (snapshot.queuedPrompts) snapshot.queuedPrompts = snapshot.queuedPrompts.map(entry => ({ ...entry, images: cleanRefs(entry.images) }));
        delete snapshot.prompt;
        delete snapshot.latestDeliveredCorrection;
        delete snapshot.response;
        if (wasLive) {
          delete snapshot.responsePreview;
          delete snapshot.responseTruncated;
          delete snapshot.responseTotalChars;
        }
        if (snapshot.worktree && !hasPublicationJournal(snapshot.worktree) && committed?.agentMerge?.rootReview && committed.agentMerge.turn === (snapshot.turns ?? 1))
          snapshot.worktree.agentMerge = committed.agentMerge;
        if (committed?.telemetry) snapshot.telemetry = committed.telemetry;
        if (committed?.taskReport) snapshot.taskReport = committed.taskReport;
        if (committed?.memoryCandidates) snapshot.memoryCandidates = committed.memoryCandidates;
        if (committed?.pendingQuestion) snapshot.pendingQuestion = committed.pendingQuestion;
        if (wasLive) {
          delete snapshot.resultPendingTurn;
          if (committed && snapshot.background && (snapshot.notifyCoordinator || snapshot.turnCallId || snapshot.callId))
            markPendingResult(snapshot);
        }
        if (committed?.evidence) snapshot.evidence = committed.evidence;
        if (committed?.status === 'completed' && committed.evidence?.threadId)
          snapshot.threadId = committed.evidence.threadId;
        if (committed?.error) snapshot.error = truncateRunText(committed.error, MAX_EVENT_DETAIL_CHARS);
        let clippedCommittedResponse: string | undefined;
        if (committed?.response !== undefined) {
          if (committed.response) snapshot.responsePreview = truncateRunText(committed.response, MAX_RESPONSE_PREVIEW_CHARS);
          const fullLen = committed.response.length;
          const isTruncated = fullLen > MAX_RESPONSE_CHARS;
          if (isTruncated) snapshot.responseTruncated = true;
          else delete snapshot.responseTruncated;
          snapshot.responseTotalChars = fullLen;
          clippedCommittedResponse = clipBounded(committed.response, MAX_RESPONSE_CHARS);
          const committedTurn = snapshot.turns ?? 1;
          let matchedFinal = false;
          for (let i = transcript.length - 1; i >= 0; i--) {
            const entry = transcript[i]!;
            if (entry.kind === 'user') break;
            if (entry.kind === 'message' && entry.text.trim() === clippedCommittedResponse.trim()) {
              entry.turn = committedTurn;
              if (isTruncated) {
                entry.truncated = true;
                entry.totalChars = fullLen;
              } else {
                delete entry.truncated;
                delete entry.totalChars;
              }
              matchedFinal = true;
              break;
            }
          }
          if (!matchedFinal && clippedCommittedResponse.trim()) {
            const turnSuffix = committedTurn > 1 ? `-t${committedTurn}` : '';
            const finalId = `final-response${turnSuffix}`;
            const finalItem: LocalAgentTranscriptItem = {
              id: finalId,
              kind: 'message',
              startedAt: item.updatedAt || now,
              updatedAt: item.updatedAt || now,
              text: clippedCommittedResponse,
              streaming: false,
              turn: committedTurn,
              ...(isTruncated ? { truncated: true, totalChars: fullLen } : {}),
            };
            const existingIdx = transcript.findIndex(entry => entry.id === finalId);
            if (existingIdx >= 0) {
              transcript[existingIdx] = finalItem;
            } else {
              const restartIdx = transcript.length > 0 && transcript[transcript.length - 1]!.id === `phase-restart-${now}`
                ? transcript.length - 1
                : transcript.length;
              transcript.splice(restartIdx, 0, finalItem);
              if (transcript.length > MAX_TRANSCRIPT_ITEMS) {
                transcript.splice(0, transcript.length - MAX_TRANSCRIPT_ITEMS);
              }
            }
          }
        }

        const interrupted = snapshot.worktree?.agentMerge;
        if (snapshot.worktree && interrupted) {
          const unfinished = interrupted.attempt && !interrupted.attempt.finishedAt;
          if (unfinished || interrupted.status === 'processing') {
            const journal = hasPublicationJournal(snapshot.worktree);
            const merged = snapshot.worktree.status === 'merged' || interrupted.status === 'merged' ||
              interrupted.outcome === 'already_integrated' || interrupted.outcome === 'newly_merged';
            snapshot.worktree.agentMerge = { ...interrupted, stageAt: now,
              ...(interrupted.status === 'processing' && { status: merged ? 'merged' : 'needs_attention',
                stage: merged && !journal ? 'complete' : 'awaiting_decision',
                reason: journal ? 'publication_unconfirmed' : 'review_interrupted',
                ...(!journal && !merged && { outcome: 'blocked' as const, previousReview: interrupted }) }),
              ...(unfinished && { attempt: { ...interrupted.attempt!, finishedAt: now } }) };
            this.dirty.add(item.runId);
          }
        }
        if (snapshot.worktree) snapshot.worktree = finalWorktreeReceipt(snapshot.worktree);
        if (snapshot.worktree?.agentMerge) history.recordMerge(snapshot.worktree.agentMerge);
        if (wasLive || parsed.version < 3 || delivery?.version === undefined) this.dirty.add(item.runId);
        this.records.set(item.runId, {
          ...(binding && { binding }), ...(ownerDeleted && { ownerDeleted }),
          delivery: restoreDelivery(delivery, item, snapshot, committed?.status === 'completed'),
          snapshot,
          history,
          transcript,
          ...(!wasLive && transcriptBlock && { deferred: { store: this.store, file: transcriptBlock } }),
          ...(typeof item.latestDeliveredCorrection === 'string' ? { latestDeliveredCorrection: item.latestDeliveredCorrection } : {}),
          ...(typeof item.prompt === 'string' ? { prompt: item.prompt } : {}),
          ...(!wasLive && typeof item.response === 'string' ? { response: item.response } : {}),
          ...(clippedCommittedResponse !== undefined ? { response: clippedCommittedResponse } : {}),
          nextSeq,
        });
      }
      this.prune();
      this.flushToDisk();
    } catch (err) {
      // Never replace an unreadable index with a partial migration.
      this.loadFailed = true;
      this.indexWarning = persistenceWarning('Could not load the run index', err);
      console.warn(this.indexWarning);
    }
  }

  private returnFailedHandoff(target: LocalAgentRunSnapshot) {
    if (!target.handoffFromRunId || target.turns !== 1 || target.worktree?.status !== 'active' ||
        (target.phase !== 'failed' && target.phase !== 'killed')) return;
    const source = this.records.get(target.handoffFromRunId)?.snapshot;
    const wt = source?.worktree;
    if (!source || source.sessionId !== target.sessionId || wt?.status !== 'handed_off' ||
        wt.handedOffToRunId !== target.runId || wt.path !== target.worktree.path || wt.branch !== target.worktree.branch ||
        wt.repoRoot !== target.worktree.repoRoot || wt.directoryIdentity !== target.worktree.directoryIdentity) return;
    // Return only ownership. Keep any edits for the original owner to inspect.
    source.worktree = { ...wt, status: 'active' };
    source.returnedFromRunId = target.runId;
    delete source.worktree.handedOffToRunId;
    source.updatedAt = Date.now();
    source.canResume = canResumeLocalAgentRun(source);
    target.worktree = { ...target.worktree, status: 'handed_off', handedOffToRunId: source.runId };
    target.canResume = false;
    if (this.store) {
      this.dirty.add(source.runId);
      this.dirty.add(target.runId);
    }
    return source;
  }

  start(input: StartTrackedRunInput, protectId?: string): string {
    const binding = input.sessionId && this.workspace?.bindings.capture(input.sessionId);
    const now = Date.now();
    const runId = `lar-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const clippedPrompt = input.prompt ? clipBounded(input.prompt, MAX_PROMPT_CHARS) : undefined;
    const images = input.images?.length ? this.storeImages(runId, input.images) : [];
    try { if (images.length) this.resolveImages(runId, images, false); }
    catch (error) { try { this.deleteImages(runId); } catch { /* preserve resolution error */ } throw error; }
    const snapshot: LocalAgentRunSnapshot = {
      runId,
      ...(input.callId ? { callId: input.callId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      background: input.background,
      ...(input.profileId ? { profileId: input.profileId } : {}),
      ...(input.profileRevision !== undefined ? { profileRevision: input.profileRevision } : {}),
      ...(input.memoryMode ? { memoryMode: input.memoryMode } : {}),
      ...(input.memoryToolNames?.length ? { memoryToolNames: [...input.memoryToolNames] } : {}),
      ...(input.requireTaskReport ? { requireTaskReport: true } : {}),
      category: input.category,
      description: truncateRunText(input.description, 200),
      ...(input.agent ? { agent: input.agent } : {}),
      nativeStorage: input.nativeStorage ?? 'shared',
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.routeSummary ? { routeSummary: input.routeSummary } : {}),
      ...(input.routeDecision && { routeDecision: structuredClone(input.routeDecision), selectionMode: input.routeDecision.selectionMode }),
      ...(input.evidence && { evidence: structuredClone(input.evidence) }),
      ...(input.agentLabel ? { agentLabel: input.agentLabel } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.cliModel ? { cliModel: input.cliModel } : {}),
      ...(input.cliEffort ? { cliEffort: input.cliEffort } : {}),
      readOnly: input.readOnly,
      ...(input.readPaths?.length ? { readPaths: [...input.readPaths] } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.cwdIdentity ? { cwdIdentity: input.cwdIdentity } : {}),
      ...(input.worktree ? { worktree: deepCloneJson(input.worktree) } : {}),
      ...(input.verification && { verification: structuredClone(input.verification) }),
      ...(input.deliveryGroup ? { deliveryGroup: input.deliveryGroup } : {}),
      ...(input.notifyCoordinator ? { notifyCoordinator: true } : {}),
      ...(input.inspectsRunId ? { inspectsRunId: input.inspectsRunId } : {}),
      ...(input.handoffFromRunId ? { handoffFromRunId: input.handoffFromRunId } : {}),
      ...(input.delegatedContext ? { delegatedContext: deepCloneJson(input.delegatedContext) } : {}),
      phase: 'selecting',
      phaseDetail: 'Probing local CLI agents…',
      startedAt: now,
      updatedAt: now,
      turns: 1,
      events: [{
        seq: 1,
        at: now,
        kind: 'phase',
        summary: 'Probing local CLI agents & selecting model',
      }],
      canCancel: false,
      canResume: false,
    };
    const transcript: LocalAgentTranscriptItem[] = [
      ...(clippedPrompt || images.length ? [{
        id: 'user-turn-1',
        kind: 'user' as const,
        at: now,
        text: clippedPrompt ?? '',
        ...(images.length ? { images } : {}),
        turn: 1,
      }] : []),
      {
        id: 'phase-selecting',
        kind: 'status',
        at: now,
        title: 'Probing local CLI agents & selecting model',
        tone: 'info',
      },
    ];
    const delivery: RunDelivery = { inputs: [] };
    if (input.handoffFromRunId) {
      const source = this.records.get(input.handoffFromRunId);
      if (!source || source.snapshot.sessionId !== input.sessionId || source.delivery.nativeOnly ||
          this.deliveryBlocker(input.handoffFromRunId)) throw new Error('Cannot recover the source delivery.');
      delivery.inputs = recoveryInputs(source.delivery).map(prior => ({
        ...structuredClone(prior), sourceRunId: prior.sourceRunId ?? source.snapshot.runId,
      }));
    }
    addInput(delivery, { id: 'user-turn-1', turn: 1, kind: delivery.inputs.length ? 'followup' : 'original' }, input);
    const previousOwner = input.handoffFromRunId && input.worktree ? this.records.get(input.handoffFromRunId) : undefined;
    const previousSnapshot = previousOwner?.snapshot;
    if (input.handoffFromRunId && input.worktree) {
      if (!previousOwner || !previousSnapshot || isLocalAgentRunLive(previousSnapshot.phase) ||
          previousSnapshot.sessionId !== input.sessionId || previousSnapshot.worktree?.status !== 'active' || pendingPublication(previousSnapshot.worktree) ||
          previousSnapshot.worktree.path !== input.worktree.path || previousSnapshot.worktree.branch !== input.worktree.branch ||
          previousSnapshot.worktree.directoryIdentity !== input.worktree.directoryIdentity ||
          previousSnapshot.worktree.repoRoot !== input.worktree.repoRoot)
        throw new Error('The source no longer owns the active worktree');
      previousOwner.snapshot = { ...previousSnapshot, updatedAt: now, canResume: false,
        worktree: { ...previousSnapshot.worktree, status: 'handed_off', handedOffToRunId: runId } };
      delete previousOwner.snapshot.resultPendingTurn;
    }
    this.records.set(runId, {
      ...(binding && { binding }),
      delivery,
      snapshot,
      history: new LocalAgentTurnHistory(runId, this.storagePath, undefined, this.store?.storage(runId)),
      transcript,
      ...(clippedPrompt !== undefined ? { prompt: clippedPrompt } : {}),
      nextSeq: 2,
    });
    if (this.store) this.dirty.add(runId);
    if (previousOwner && previousSnapshot) {
      if (this.store) this.dirty.add(previousSnapshot.runId);
      this.flushToDisk();
      if (this.indexWarning) {
        this.records.delete(runId);
        previousOwner.snapshot = previousSnapshot;
        try { this.deleteImages(runId); } catch { /* Preserve the commit error. */ }
        throw new Error(this.indexWarning);
      }
      this.emitChange({ type: 'upsert', runId: previousSnapshot.runId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}) }, true);
    }
    if (binding && !previousOwner) {
      try { this.assertRunPersisted(runId); }
      catch (error) {
        this.records.delete(runId);
        if (images.length) this.deleteImages(runId);
        throw error;
      }
    }
    this.prune(input.handoffFromRunId ?? protectId);
    this.emitChange({
      type: 'upsert',
      runId,
      ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
    }, true);
    this.flushToDisk();
    return runId;
  }

  // Private recovery data is never part of cloneSnapshot or tracker change events.
  deliveryState(runId: string) {
    const state = this.records.get(runId)?.delivery;
    return state && structuredClone(state);
  }

  requiresOriginalThread(runId: string) {
    return this.records.get(runId)?.delivery.nativeOnly === true;
  }

  deliveryBlocker(runId: string): string | undefined {
    const rec = this.records.get(runId);
    if (rec?.delivery.blocked) return 'Delivery unknown or recovery record incomplete. Automatic replay is disabled.';
    if (rec?.delivery.inputs.some(item => item.status === 'unknown' ||
        (item.status === 'sending' && (item.kind === 'steer' || !isLocalAgentRunLive(rec.snapshot.phase)))))
      return UNKNOWN_DELIVERY;
  }

  stageTurnContext(runId: string, turn: number, summary: DelegatedContextSummary, title: string, mounted: boolean) {
    const rec = this.records.get(runId);
    if (!rec || !this.isLiveTurn(runId, turn)) return;
    rec.pendingContext = { summary: deepCloneJson(summary), title };
    const input = turnInput(rec, turn);
    if (input && rec.delivery.inputs.some(item => item.materials)) input.mounted = mounted;
  }

  private checkpointSending(rec: MutableRunRecord, input: DeliveryInput) {
    const { runId } = rec.snapshot;
    if (input.queuedItemId && !rec.snapshot.queuedPrompts?.some(item => item.id === input.queuedItemId))
      throw new Error('Queued prompt was removed before submission');
    input.status = 'sending';
    this.schedulePersist(runId);
    try { this.assertRunPersisted(runId); }
    catch (error) {
      input.status = 'prepared';
      if (input.kind === 'steer') endInput(rec.delivery, input, rec.snapshot);
      rec.snapshot.queuePaused = true;
      throw error;
    }
  }

  promptSending(runId: string, turn: number) {
    const rec = this.records.get(runId);
    const input = rec && turnInput(rec, turn);
    if (!rec || !input || !this.isLiveTurn(runId, turn) || rec.cancelling) throw new Error('Stale turn');
    if (input.status === 'prepared') this.checkpointSending(rec, input);
  }

  /** A lease refusal must find an untouched input. A certified native rejection
   * must also settle as not_sent instead of unknown when no retry is possible. */
  recordInitialAgyRejection(runId: string, accountId: string, phase: 'lease' | 'native'): boolean {
    const rec = this.records.get(runId);
    if (!rec || rec.cancelling || !this.isLiveTurn(runId, 1) || rec.snapshot.agent !== 'agy' ||
        rec.snapshot.accountId !== accountId || rec.snapshot.threadId || rec.snapshot.handoffFromRunId ||
        rec.delivery.blocked || rec.delivery.inputs.length !== 1) return false;
    const input = turnInput(rec, 1);
    if (input?.kind !== 'original') return false;
    if (phase === 'lease') return input.status === 'prepared';
    if (input.status !== 'sending') return false;
    input.status = 'prepared';
    this.schedulePersist(runId);
    return true;
  }

  confirmTurnPrompt(runId: string, turn: number, threadId?: string): void {
    const rec = this.records.get(runId);
    if (!rec || rec.cancelling || !this.isLiveTurn(runId, turn)) return;
    const input = turnInput(rec, turn);
    if (!input || input.status === 'accepted') return;
    acceptInput(rec.delivery, input, rec.snapshot);
    if (threadId) rec.snapshot.threadId = threadId;
    const pending = rec.pendingContext;
    if (pending) rec.snapshot.delegatedContext = pending.summary;
    delete rec.pendingContext;
    updateCorrection(rec);
    this.schedulePersist(runId, true);
    if (pending) this.upsertTranscript(runId, {
      id: `delegated-context-t${turn}`, kind: 'status', at: Date.now(), title: pending.title, tone: 'info',
    });
  }

  assertSteerTarget(runId: string, turn: number, itemId?: string) {
    const rec = this.records.get(runId);
    if (!rec || (rec.snapshot.turns ?? 1) !== turn) throw new Error('selection_stale');
    if (!itemId) return;
    if (!rec.snapshot.queuedPrompts?.some(item => item.id === itemId)) throw new Error('Queued prompt changed');
    if (turnInput(rec, turn)?.queuedItemId === itemId) throw new Error('Queued prompt is already being sent');
  }

  beginSteer(runId: string, turn: number, prompt: string, itemId?: string, callId?: string) {
    const rec = this.records.get(runId);
    if (!rec || !this.isLiveTurn(runId, turn) || rec.cancelling || this.deliveryBlocker(runId))
      throw new Error('Cannot steer this turn');
    this.assertSteerTarget(runId, turn, itemId);
    const id = 'steer-' + (callId ? this.newDeliveryKey(rec, callId) : randomUUID());
    const input = addInput(rec.delivery, { id, turn, kind: 'steer' }, { prompt }, itemId);
    this.checkpointSending(rec, input);
    return id;
  }

  settleSteer(runId: string, turn: number, id: string, status: 'accepted' | 'unknown' | 'not_sent') {
    const rec = this.records.get(runId);
    const input = rec?.delivery.inputs.find(item => item.id === id && item.turn === turn && !item.sourceRunId);
    if (!rec || rec.snapshot.turns !== turn || input?.status !== 'sending') throw new Error(UNKNOWN_DELIVERY);
    if (status === 'accepted') {
      acceptInput(rec.delivery, input, rec.snapshot);
      updateCorrection(rec);
    } else {
      if (status === 'not_sent') input.status = 'prepared';
      endInput(rec.delivery, input, rec.snapshot);
    }
    this.schedulePersist(runId);
    try { this.assertRunPersisted(runId); }
    catch (err) {
      rec.snapshot.queuePaused = true;
      if (status !== 'not_sent')
        throw new Error(`Steer delivery ${status}. Queue paused. Do not resend. receipt_persistence_failed`, { cause: err });
      throw err;
    }
  }

  handoffCorrection(runId: string): string | undefined {
    const rec = this.records.get(runId);
    if (!rec) return;
    return latestCorrection(rec.delivery);
  }

  prepareResume(runId: string, prompt: string, {
    recreated, queuedItemId, images, callId, requireTaskReport, turnMeta, context, constraints, materials,
  }: Omit<InputContent, 'prompt'> & {
    callId?: string | undefined;
    requireTaskReport?: boolean | undefined;
    recreated?: LocalAgentWorktreeInfo | undefined;
    queuedItemId?: string | undefined;
    images?: LocalAgentImageAttachment[] | undefined;
    turnMeta?: Pick<LocalAgentRunSnapshot, 'model' | 'effort' | 'cliModel' | 'cliEffort' | 'readPaths' | 'evidence' | 'routeSummary' | 'readOnly'> & { background?: boolean };
  } = {}): { turn: number; snapshot: LocalAgentRunSnapshot } | undefined {
    const rec = this.records.get(runId);
    if (!rec) return undefined;
    if (this.ownerBlock(rec) || this.deliveryBlocker(runId) || (rec.delivery.nativeOnly && !rec.snapshot.threadId)) return undefined;
    if (isLocalAgentRunLive(rec.snapshot.phase) || rec.snapshot.sessionArchived || this.sessionLocks.has(runId)) return undefined;
    const worktree = rec.snapshot.worktree;
    if (worktree && isWorktreeClosedForResume(worktree)) return undefined;
    if (recreated) {
      if (!worktree || !isEmptyCleanedWorktree(worktree)) return undefined;
    } else if (worktree && worktree.status !== 'active') return undefined;
    if (queuedItemId && !rec.snapshot.queuedPrompts?.some(item => item.id === queuedItemId)) return undefined;
    const now = Date.now();
    const nextTurn = (rec.snapshot.turns ?? 1) + 1;
    if (!Number.isSafeInteger(nextTurn)) return undefined;
    hydrateTranscript(rec);
    const clippedPrompt = clipBounded(prompt, MAX_PROMPT_CHARS);
    const storedImages = images?.length ? this.storeImages(runId, images) : [];
    addInput(rec.delivery, { id: `user-turn-${nextTurn}`, turn: nextTurn, kind: 'followup' },
      { prompt, ...(materials && { materials }), ...(context && { context }), ...(constraints && { constraints }) }, queuedItemId);
    // Keep the queue entry until acknowledgement, including across a failed preflight.
    if (queuedItemId) delete rec.snapshot.queuePaused;
    else if (rec.snapshot.pendingQuestion && rec.snapshot.queuedPrompts?.length) rec.snapshot.queuePaused = true;
    if (recreated) {
      rec.snapshot.worktree = { ...recreated };
      rec.snapshot.cwd = recreated.path;
      rec.transcript.push({
        id: `worktree-recreated-${nextTurn}`, kind: 'status', at: now, tone: 'neutral',
        title: 'Recreated the isolated worktree after empty cleanup', detail: recreated.path,
      });
    }
    delete rec.snapshot.receipt;
    delete rec.snapshot.returnedFromRunId;
    delete rec.snapshot.taskReport;
    delete rec.snapshot.memoryCandidates;
    delete rec.snapshot.pendingQuestion;
    delete rec.snapshot.resultPendingTurn;
    delete rec.snapshot.readPaths;
    if (rec.snapshot.worktree) delete rec.snapshot.worktree.agentMerge;
    if (requireTaskReport) rec.snapshot.requireTaskReport = true;
    else delete rec.snapshot.requireTaskReport;
    if (callId) rec.snapshot.turnCallId = callId;
    else delete rec.snapshot.turnCallId;
    rec.snapshot.turns = nextTurn;
    rec.snapshot.phase = 'running';
    rec.snapshot.phaseDetail = `Resuming session (turn ${nextTurn})…`;
    rec.snapshot.updatedAt = now;
    delete rec.snapshot.finishedAt;
    delete rec.snapshot.jobId; // A legacy job, if present, belonged to an earlier turn.
    if (turnMeta) {
      delete rec.snapshot.cliEffort;
      Object.assign(rec.snapshot, turnMeta);
    } else if (rec.snapshot.evidence) {
      const { approvalPolicy, writeBoundary, accountId, threadId } = rec.snapshot.evidence;
      rec.snapshot.evidence = { approvalPolicy, writeBoundary, ...(accountId ? { accountId } : {}), ...(threadId ? { threadId } : {}) };
    }
    delete rec.snapshot.durationMs;
    delete rec.snapshot.error;
    delete rec.snapshot.usage;
    if (rec.snapshot.telemetry) {
      rec.priorTelemetry = rec.snapshot.telemetry;
      rec.snapshot.telemetry = runTelemetry(rec.priorTelemetry, nextTurn)!;
    }
    delete rec.snapshot.continuationMode;
    delete rec.snapshot.responsePreview;
    delete rec.snapshot.responseTruncated;
    delete rec.snapshot.responseTotalChars;
    delete rec.response;
    rec.cancelling = false;
    rec.snapshot.canCancel = Boolean(rec.cancel);
    rec.snapshot.canResume = false;
    rec.transcript.push({
      id: `user-turn-${nextTurn}`,
      kind: 'user',
      at: now,
      text: clippedPrompt,
      ...(storedImages.length ? { images: storedImages } : {}),
      turn: nextTurn,
    });
    if (rec.transcript.length > MAX_TRANSCRIPT_ITEMS) {
      rec.transcript.splice(0, rec.transcript.length - MAX_TRANSCRIPT_ITEMS);
      if (this.store) this.pendingImagePrunes.add(runId);
    }
    // Direct inserts and head eviction change the positions of indexed items.
    delete rec.transcriptIndexById;
    this.appendEvent(runId, 'phase', `Follow-up prompt (turn ${nextTurn})`);
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId, true);
    return { turn: nextTurn, snapshot: cloneSnapshot(rec, true) };
  }

  setCancel(runId: string, cancel: ((reason?: string) => void) | undefined): void {
    const rec = this.records.get(runId);
    if (!rec) return;
    rec.cancel = cancel;
    rec.snapshot.canCancel = Boolean(cancel) && isLocalAgentRunLive(rec.snapshot.phase);
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId);
  }

  updateMeta(
    runId: string,
    patch: Partial<Pick<
      LocalAgentRunSnapshot,
      'deliveryGroup' | 'requireTaskReport' | 'evidence' | 'appliedPolicy' | 'delegatedContext' | 'accountId' | 'routeSummary' | 'routeDecision' | 'background' | 'jobId' | 'agent' | 'agentLabel' | 'model' | 'effort' | 'cliModel' | 'cliEffort' | 'selectionMode' | 'cwd' | 'readOnly' | 'readPaths' | 'threadId' | 'usage' | 'continuationMode' | 'fastApplied' | 'profileId' | 'profileRevision' | 'memoryMode' | 'memoryToolNames'
    >> & { review?: LocalAgentRunReviewInfo; worktree?: LocalAgentWorktreeInfo },
  ): void {
    const rec = this.records.get(runId);
    if (!rec) return;
    if ('nativeStorage' in patch) throw new Error('Cannot change session storage');
    if (patch.agent && patch.agent !== rec.snapshot.agent) delete rec.snapshot.accountId;
    const accountChanged = patch.accountId !== undefined && patch.accountId !== rec.snapshot.accountId;
    if (accountChanged) delete rec.snapshot.threadId;
    const identityChanged = (patch.threadId && patch.threadId !== rec.snapshot.threadId)
      || (patch.agent && patch.agent !== rec.snapshot.agent);
    Object.assign(rec.snapshot, patch);
    if (patch.usage && isLocalAgentRunLive(rec.snapshot.phase)) recordUsage(rec, patch.usage);
    if (patch.routeDecision) rec.snapshot.routeDecision = structuredClone(patch.routeDecision);
    if (patch.appliedPolicy) rec.snapshot.appliedPolicy = { ...patch.appliedPolicy, additionalReadRoots: [...patch.appliedPolicy.additionalReadRoots] };
    if (patch.delegatedContext) rec.snapshot.delegatedContext = deepCloneJson(patch.delegatedContext);
    if (patch.memoryToolNames) rec.snapshot.memoryToolNames = [...patch.memoryToolNames];
    if (patch.worktree) rec.snapshot.worktree = { ...patch.worktree };
    rec.snapshot.canResume = canResumeLocalAgentRun(rec.snapshot);
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    });
    this.schedulePersist(runId, Boolean(patch.routeDecision || patch.worktree || identityChanged || accountChanged));
  }

  updateWorktree(runId: string, worktree: LocalAgentWorktreeInfo): LocalAgentRunSnapshot | undefined {
    const rec = this.records.get(runId);
    if (!rec) return undefined;
    this.updateWorktrees([{ runId, worktree }]);
    return cloneSnapshot(rec, true);
  }

  /** Publish all journal shards with one manifest replacement, then notify observers. */
  updateWorktrees(changes: { runId: string; worktree: LocalAgentWorktreeInfo }[]) {
    const records = changes.map(({ runId, worktree }) => {
      const rec = this.records.get(runId);
      if (!rec) throw new Error('selection_stale');
      return { runId, rec, worktree: finalWorktreeReceipt(worktree) };
    });
    for (const { rec, runId, worktree } of records) {
      rec.snapshot.worktree = { ...worktree };
      if (worktree.agentMerge) rec.history.recordMerge(worktree.agentMerge);
      rec.snapshot.canResume = canResumeLocalAgentRun(rec.snapshot);
      rec.snapshot.updatedAt = Date.now();
      if (this.store) this.dirty.add(runId);
    }
    this.flushToDisk();
    for (const { rec, runId } of records)
      this.emitChange({ type: 'upsert', runId, ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}) }, true);
  }

  setPhase(runId: string, phase: LocalAgentRunPhase, phaseDetail?: string, recordEvent = true): void {
    const rec = this.records.get(runId);
    if (!rec || !isLocalAgentRunLive(rec.snapshot.phase)) return;
    if (phase === 'completed' || phase === 'failed' || phase === 'killed') {
      this.finish(runId, { phase, ...(phaseDetail !== undefined ? { phaseDetail } : {}) });
      return;
    }
    const now = Date.now();
    rec.snapshot.phase = phase;
    if (phaseDetail !== undefined) rec.snapshot.phaseDetail = truncateRunText(phaseDetail, MAX_EVENT_SUMMARY_CHARS);
    rec.snapshot.updatedAt = now;
    rec.snapshot.canCancel = Boolean(rec.cancel) && isLocalAgentRunLive(phase);
    rec.snapshot.canResume = canResumeLocalAgentRun(rec.snapshot);
    if (recordEvent && phaseDetail) {
      this.appendEvent(runId, 'phase', phaseDetail);
      this.upsertTranscript(runId, {
        id: `phase-${phase}`,
        kind: 'status',
        at: now,
        title: phaseDetail,
        tone: 'info',
      });
    }
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId, true);
  }

  upsertTranscript(runId: string, item: LocalAgentTranscriptItem): void {
    const rec = this.records.get(runId);
    if (!rec) return;
    hydrateTranscript(rec);
    let normalizedItem: LocalAgentTranscriptItem;
    if (item.kind === 'message') {
      const turn = item.turn ?? rec.snapshot.turns ?? 1;
      const normLen = normalizedLength(item.text);
      const isTruncated = normLen > MAX_RESPONSE_CHARS || item.truncated === true;
      const { truncated: _t, totalChars: _tc, ...rest } = item;
      normalizedItem = {
        ...rest,
        turn,
        text: clipBounded(item.text, MAX_RESPONSE_CHARS),
        ...(isTruncated
          ? { truncated: true, totalChars: Math.max(item.totalChars ?? 0, normLen) }
          : {}),
      };
    } else if (item.kind === 'thinking') {
      normalizedItem = {
        ...item,
        ...(item.title !== undefined ? { title: clipBounded(item.title, MAX_TOOL_TITLE_CHARS) } : {}),
        text: clipBounded(item.text, MAX_THINKING_CHARS),
      };
    } else if (item.kind === 'tool') {
      normalizedItem = {
        ...item,
        title: clipBounded(item.title, MAX_TOOL_TITLE_CHARS),
        ...(item.summary !== undefined ? { summary: clipBounded(item.summary, MAX_TOOL_SUMMARY_CHARS) } : {}),
        ...(item.command !== undefined ? { command: clipBounded(item.command, MAX_TOOL_COMMAND_CHARS) } : {}),
        ...(item.input !== undefined ? { input: clipBounded(item.input, MAX_TOOL_INPUT_CHARS) } : {}),
        ...(item.output !== undefined ? { output: clipBounded(item.output, MAX_TOOL_OUTPUT_CHARS) } : {}),
      };
    } else if (item.kind === 'user' && item.images?.length) {
      normalizedItem = { ...item, images: this.storeImages(runId, item.images) };
    } else {
      normalizedItem = { ...item };
    }

    if (!rec.transcriptIndexById) {
      rec.transcriptIndexById = new Map();
      for (let i = 0; i < rec.transcript.length; i++) rec.transcriptIndexById.set(rec.transcript[i]!.id, i);
    }
    const idx = rec.transcriptIndexById.get(normalizedItem.id) ?? -1;
    if (idx >= 0) {
      const prev = rec.transcript[idx]!;
      if (prev.kind === 'tool' && normalizedItem.kind === 'tool') {
        rec.transcript[idx] = {
          ...prev,
          ...normalizedItem,
          startedAt: prev.startedAt,
          ...(normalizedItem.input !== undefined ? { input: normalizedItem.input } : prev.input !== undefined ? { input: prev.input } : {}),
          ...(normalizedItem.command !== undefined ? { command: normalizedItem.command } : prev.command !== undefined ? { command: prev.command } : {}),
          ...(normalizedItem.output !== undefined ? { output: normalizedItem.output } : prev.output !== undefined ? { output: prev.output } : {}),
          ...(normalizedItem.summary !== undefined ? { summary: normalizedItem.summary } : prev.summary !== undefined ? { summary: prev.summary } : {}),
        };
      } else if (prev.kind === 'thinking' && normalizedItem.kind === 'thinking') {
        rec.transcript[idx] = {
          ...prev,
          ...normalizedItem,
          startedAt: prev.startedAt,
          text: normalizedItem.text || prev.text,
        };
      } else if (prev.kind === 'message' && normalizedItem.kind === 'message') {
        const nextMessage: Extract<LocalAgentTranscriptItem, { kind: 'message' }> = {
          ...prev,
          ...normalizedItem,
          startedAt: prev.startedAt,
          text: normalizedItem.text || prev.text,
          turn: normalizedItem.turn ?? prev.turn ?? (rec.snapshot.turns ?? 1),
        };
        if (normalizedItem.text && !normalizedItem.truncated && normalizedItem.text !== prev.text) {
          delete nextMessage.truncated;
          delete nextMessage.totalChars;
        }
        rec.transcript[idx] = nextMessage;
      } else {
        rec.transcript[idx] = normalizedItem;
      }
    } else {
      rec.transcriptIndexById.set(normalizedItem.id, rec.transcript.length);
      rec.transcript.push(normalizedItem);
      if (rec.transcript.length > MAX_TRANSCRIPT_ITEMS) {
        rec.transcript.splice(0, rec.transcript.length - MAX_TRANSCRIPT_ITEMS);
        rec.transcriptIndexById.clear();
        for (let i = 0; i < rec.transcript.length; i++) rec.transcriptIndexById.set(rec.transcript[i]!.id, i);
        if (this.store) this.pendingImagePrunes.add(runId);
      }
    }
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    });
    this.schedulePersist(runId);
  }

  appendEvent(runId: string, kind: LocalAgentRunEventKind, summary: string, detail?: string): void {
    const rec = this.records.get(runId);
    if (!rec) return;
    const cleanSummary = truncateRunText(summary, MAX_EVENT_SUMMARY_CHARS);
    if (!cleanSummary) return;
    const now = Date.now();
    const cleanDetail = detail ? truncateRunText(detail, MAX_EVENT_DETAIL_CHARS) : undefined;
    const last = rec.snapshot.events[rec.snapshot.events.length - 1];
    if (last && (
      (kind === 'message' && last.kind === 'message') ||
      (kind === 'thinking' && last.kind === 'thinking') ||
      (kind === 'tool' && last.kind === 'tool' && last.summary === cleanSummary)
    )) {
      last.at = now;
      last.summary = cleanSummary;
      if (cleanDetail !== undefined) last.detail = cleanDetail;
    } else {
      const event: LocalAgentRunEvent = {
        seq: rec.nextSeq++,
        at: now,
        kind,
        summary: cleanSummary,
        ...(cleanDetail !== undefined ? { detail: cleanDetail } : {}),
      };
      rec.snapshot.events.push(event);
      if (rec.snapshot.events.length > MAX_EVENTS_PER_RUN) {
        rec.snapshot.events.splice(0, rec.snapshot.events.length - MAX_EVENTS_PER_RUN);
      }
    }
    rec.snapshot.phaseDetail = cleanSummary;
    rec.snapshot.updatedAt = now;
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    });
    this.schedulePersist(runId);
  }

  finish(
    runId: string,
    outcome: {
      phase: 'completed' | 'failed' | 'killed';
      notify?: boolean;
      source?: LocalTurnReceipt['source'];
      code?: LocalTurnReceipt['code'];
      policyDenials?: number;
      pendingQuestion?: LocalPendingQuestion;
      phaseDetail?: string;
      durationMs?: number;
      threadId?: string;
      usage?: Record<string, unknown>;
      response?: string;
      error?: string;
    },
    expectedTurn?: number,
  ): LocalAgentTurnResult | undefined {
    const rec = this.records.get(runId);
    if (!rec || !isLocalAgentRunLive(rec.snapshot.phase)) return undefined;
    const turn = rec.snapshot.turns ?? 1;
    if (expectedTurn !== undefined && expectedTurn !== turn) return undefined;
    const now = Date.now();
    if (rec.cancelling && outcome.source !== 'host_cancel') {
      outcome = { phase: 'killed', source: 'host_cancel', error: 'Cancelled by owner' };
    }
    delete rec.snapshot.cancelRequested;
    if (outcome.phase === 'completed') this.confirmTurnPrompt(runId, turn, outcome.threadId);
    else {
      const input = turnInput(rec, turn);
      if (input?.status === 'sending') {
        outcome = { ...outcome, error: [UNKNOWN_DELIVERY, outcome.error].filter(Boolean).join(' ') };
      }
      if (input) endInput(rec.delivery, input, rec.snapshot);
    }
    delete rec.pendingContext;
    const required = rec.snapshot.requireTaskReport === true;
    const assessed = outcome.phase === 'completed'
      ? assessLocalDelivery(runId, turn, required && !outcome.pendingQuestion, outcome.response ?? '',
        rec.snapshot.evidence?.changedFilesTruncated ? undefined : rec.snapshot.evidence?.changedFiles)
      : { receipt: { source: outcome.source ?? (outcome.phase === 'killed' ? 'host_cancel' : 'host'), delivery: 'missing' as const,
        acceptance: (required ? 'incomplete' : 'not_requested') as LocalTurnReceipt['acceptance'], sideEffects: 'unknown' as const } };
    const receipt: LocalTurnReceipt = outcome.phase === 'completed' && outcome.pendingQuestion
      ? {
          ...assessed.receipt,
          delivery: (outcome.response ?? '').trim() ? 'answer' : 'missing',
          acceptance: required ? 'incomplete' : 'not_requested',
          detail: 'Awaiting coordinator reply.',
        }
      : assessed.receipt;
    const taskReport = assessed.taskReport;
    if (taskReport) rec.snapshot.taskReport = taskReport;
    const memoryCandidates = normalizeMemoryCandidates(taskReport?.memoryCandidates ?? extractMemoryCandidates(outcome.response ?? ''));
    if (memoryCandidates.length) rec.snapshot.memoryCandidates = memoryCandidates;
    else delete rec.snapshot.memoryCandidates;
    if (outcome.pendingQuestion) {
      rec.snapshot.pendingQuestion = deepCloneJson(outcome.pendingQuestion);
    } else {
      delete rec.snapshot.pendingQuestion;
    }
    if (outcome.code) receipt.code = outcome.code;
    if (outcome.policyDenials) receipt.policyDenials = outcome.policyDenials;
    rec.snapshot.receipt = receipt;
    rec.snapshot.phase = outcome.phase;
    if (outcome.notify ?? (rec.snapshot.background && rec.snapshot.notifyCoordinator)) markPendingResult(rec.snapshot);
    rec.snapshot.finishedAt = now;
    rec.snapshot.updatedAt = now;
    rec.snapshot.durationMs = outcome.durationMs ?? Math.max(0, now - rec.snapshot.startedAt);
    rec.snapshot.canCancel = false;
    rec.cancelling = false;
    rec.cancel = undefined;
    if (outcome.pendingQuestion) {
      rec.snapshot.phaseDetail = truncateRunText(`Awaiting coordinator reply: ${outcome.pendingQuestion.question}`, MAX_EVENT_SUMMARY_CHARS);
    } else if (outcome.phaseDetail !== undefined) {
      rec.snapshot.phaseDetail = truncateRunText(outcome.phaseDetail, MAX_EVENT_SUMMARY_CHARS);
    }
    if (outcome.usage) {
      rec.snapshot.usage = outcome.usage;
      recordUsage(rec, outcome.usage);
    }
    rec.snapshot.canResume = canResumeLocalAgentRun(rec.snapshot);
    const returned = this.returnFailedHandoff(rec.snapshot);
    if (returned) this.upsertTranscript(returned.runId, { kind: 'status', id: 'handoff-return-' + runId,
      at: now, tone: 'warning', title: 'Handoff failed. Worktree returned for inspection.', detail: runId });

    // Always converge any lingering streaming/running transcript entries (even when response is present).
    settleTranscriptItems(rec.transcript, outcome.phase);

    if (outcome.response !== undefined) {
      const fullLen = outcome.response.length;
      const isTruncated = fullLen > MAX_RESPONSE_CHARS;
      if (isTruncated) rec.snapshot.responseTruncated = true;
      else delete rec.snapshot.responseTruncated;
      rec.snapshot.responseTotalChars = fullLen;
      rec.response = clipBounded(outcome.response, MAX_RESPONSE_CHARS);
      rec.snapshot.responsePreview = truncateRunText(rec.response, MAX_RESPONSE_PREVIEW_CHARS);
      let matchedFinal = false;
      for (let i = rec.transcript.length - 1; i >= 0; i--) {
        const entry = rec.transcript[i]!;
        if (entry.kind === 'user') break; // Only match against the current turn's messages.
        if (entry.kind === 'message' && entry.text.trim() === rec.response.trim()) {
          entry.turn = turn;
          if (isTruncated) {
            entry.truncated = true;
            entry.totalChars = fullLen;
          } else {
            delete entry.truncated;
            delete entry.totalChars;
          }
          matchedFinal = true;
          break;
        }
      }
      if (!matchedFinal && rec.response.trim()) {
        const turnSuffix = turn > 1 ? `-t${turn}` : '';
        this.upsertTranscript(runId, {
          id: `final-response${turnSuffix}`,
          kind: 'message',
          startedAt: now,
          updatedAt: now,
          text: outcome.response,
          streaming: false,
          turn,
          ...(isTruncated ? { truncated: true, totalChars: fullLen } : {}),
        });
      }
    } else {
      delete rec.snapshot.responseTruncated;
      delete rec.snapshot.responseTotalChars;
    }

    if (outcome.error !== undefined) {
      rec.snapshot.error = truncateRunText(outcome.error, MAX_EVENT_DETAIL_CHARS);
      this.appendEvent(runId, 'error', outcome.error);
      this.upsertTranscript(runId, {
        id: `phase-outcome-${now}`,
        kind: 'status',
        at: now,
        title: outcome.phase === 'killed' ? 'Stopped' : 'Failed',
        ...(receipt.code && { code: receipt.code }),
        detail: rec.snapshot.error,
        tone: outcome.phase === 'killed' ? 'warning' : 'error',
      });
    } else if (outcome.phase === 'completed') {
      this.appendEvent(runId, 'phase', outcome.phaseDetail ?? 'Completed');
    } else if (outcome.phase === 'killed') {
      this.appendEvent(runId, 'phase', outcome.phaseDetail ?? 'Stopped');
    }

    if (this.onRunSettled && rec.snapshot.worktree?.status === 'active') {
      try { this.onRunSettled(cloneSnapshot(rec, false)); }
      catch { /* listener errors must not break finish */ }
    }
    const saved = rec.history.save({
      runId, turn, status: outcome.phase, receipt,
      ...(rec.snapshot.telemetry && { telemetry: rec.snapshot.telemetry }),
      ...(taskReport ? { taskReport } : {}),
      ...(memoryCandidates.length ? { memoryCandidates } : {}),
      ...(outcome.pendingQuestion ? { pendingQuestion: deepCloneJson(outcome.pendingQuestion) } : {}),
      ...(rec.snapshot.turnCallId ? { callId: rec.snapshot.turnCallId } : {}),
      ...(rec.snapshot.evidence ? { evidence: deepCloneJson(rec.snapshot.evidence) } : {}),
      ...(rec.snapshot.routeSummary ? { routeSummary: rec.snapshot.routeSummary } : {}),
      ...(rec.snapshot.accountId ? { accountId: rec.snapshot.accountId } : {}),
      ...(outcome.response !== undefined ? { response: outcome.response } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    });
    this.prune(runId); // All other runs may still be live: do not expire the result we just returned.
    this.schedulePersist(runId, true);
    if (this.store && !this.dirty.has(runId)) {
      const compact = this.store.compactSettled(runId, rec.transcript);
      if (compact) {
        rec.transcript = compact.inline;
        rec.deferred = { store: this.store, file: compact.file };
        delete rec.transcriptIndexById;
      }
    }
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    return this.withIndexWarning(saved);
  }

  acknowledgeResults(sessionId: string, createdAt: number, results: readonly { runId: string; turn: number }[]): void {
    const changed: string[] = [];
    for (const { runId, turn } of results) {
      const run = this.records.get(runId)?.snapshot;
      if (!run || run.sessionId !== sessionId || this.ownerBlock(this.records.get(runId)!) || run.startedAt < createdAt ||
          run.resultPendingTurn !== turn || (run.turns ?? 1) !== turn) continue;
      delete run.resultPendingTurn;
      if (this.store) this.dirty.add(runId);
      changed.push(runId);
    }
    if (!changed.length) return;
    this.flushToDisk();
    for (const runId of changed) this.emitChange({ type: 'upsert', runId, sessionId }, true);
  }

  isLiveTurn(runId: string, turn: number): boolean {
    const run = this.records.get(runId)?.snapshot;
    return !!run && (run.turns ?? 1) === turn && isLocalAgentRunLive(run.phase);
  }

  private turnSource(runId: string, includeArchived: boolean) {
    const rec = this.records.get(runId);
    if (rec) return { snapshot: rec.snapshot, history: rec.history, archived: !!rec.snapshot.sessionArchived };
    if (!includeArchived || !this.store) return;
    try {
      const stored = this.store.readSession(runId);
      if (stored) return {
        snapshot: stored.snapshot, archived: true,
        history: new LocalAgentTurnHistory(runId, this.storagePath, stored.turnIndex),
      };
    } catch { /* Keep unreadable archives unavailable. */ }
  }

  turnTelemetry(runId: string, turn: number, includeArchived = false) {
    const source = this.turnSource(runId, includeArchived);
    if (!source) return;
    const sample = turn === source.snapshot.turns ? source.snapshot.telemetry?.latest : source.history.get(turn)?.telemetry?.latest;
    return sample?.turn === turn ? { ...sample } : undefined;
  }

  turnOutput(runId: string, turn: number) {
    const source = this.turnSource(runId, true);
    const saved = source?.history.get(turn);
    if (!source || !saved) return;
    const sample = turn === source.snapshot.turns ? source.snapshot.telemetry?.latest : saved.telemetry?.latest;
    return { result: this.withIndexWarning(saved), archived: source.archived,
      ...(sample?.turn === turn && { telemetry: { ...sample } }) };
  }

  turnResult(runId: string, turn: number, includeArchived = false): LocalAgentTurnResult | undefined {
    const result = this.turnSource(runId, includeArchived)?.history.get(turn);
    return result && this.withIndexWarning(result);
  }

  // One synchronous lookup per run. Recheck the binding on each read and
  // never admit a replacement record through an old reader.
  sessionResults(sessionId: string, runId: string, includeArchived = true) {
    const hot = this.records.get(runId);
    const summary = !hot && includeArchived ? this.store?.saved.get(runId) : undefined;
    if (!hot && summary?.owner !== sessionId) return;
    let stored: StoredRun | undefined;
    try { if (!hot) stored = this.store?.readSession(runId); } catch { return; }
    const record = hot ?? stored;
    if (!record || record.snapshot.sessionId !== sessionId || this.ownerBlock(record)) return;
    const snapshot = hot ? cloneSnapshot(hot, false) : record.snapshot;
    const generation = record.snapshot.turns;
    const history = hot?.history ?? new LocalAgentTurnHistory(runId, this.storagePath, stored?.turnIndex);
    return {
      snapshot, archived: !hot || Boolean(snapshot.sessionArchived),
      read: (target?: number | 'completed') => {
        if (this.ownerBlock(record) || record.snapshot.turns !== generation || this.records.get(runId) !== hot ||
            (summary && this.store?.saved.get(runId) !== summary)) return;
        const turn = target === 'completed' ? history.latestCompleted(snapshot.turns ?? 1) : target ?? snapshot.turns ?? 1;
        const result = turn && history.get(turn);
        return result ? this.withIndexWarning(result) : undefined;
      },
    };
  }

  getForSession(sessionId: string, runId: string, includeArchived = true) {
    const found = this.sessionResults(sessionId, runId, includeArchived);
    if (found) return { snapshot: found.snapshot, archived: found.archived };
  }

  turnResultForSession(sessionId: string, runId: string, turn?: number, includeArchived = true) {
    const found = this.sessionResults(sessionId, runId, includeArchived);
    const result = found?.read(turn);
    if (result) return { result, archived: found!.archived };
  }

  latestCompleted(runId: string, maxTurn: number) {
    const turn = this.records.get(runId)?.history.latestCompleted(maxTurn);
    return turn ? this.turnResult(runId, turn) : undefined;
  }

  /** Lists hot runs for `sessionId` plus optional cold archived session summaries owned by `sessionId`. */
  listSessionRuns(sessionId: string, includeArchived = false): {
    hot: LocalAgentRunSnapshot[];
    archived: SessionSummary[];
    archivedCount: number;
  } {
    const hot = this.list(sessionId);
    const archivedAll: SessionSummary[] = [];
    if (this.store) {
      for (const row of this.store.saved.values()) {
        if (row.owner === sessionId && !this.records.has(row.runId)) {
          const saved = this.store.readSession(row.runId);
          if (saved && !this.ownerBlock(saved)) archivedAll.push({ ...row });
        }
      }
      archivedAll.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    }
    return {
      hot,
      archived: includeArchived ? archivedAll : [],
      archivedCount: archivedAll.length,
    };
  }

  admittedCall(sessionId: string, callId: string): {
    runId: string; turn: number; delivery?: 'steered' | 'queued' | 'sending' | 'unknown' | 'not_sent';
  } | undefined {
    const key = deliveryKey(sessionId, callId);
    const queuePrefix = `q-${key}-`;
    for (const rec of this.records.values()) {
      const { snapshot, history, delivery, transcript } = rec;
      if (snapshot.sessionId !== sessionId || this.ownerBlock(rec)) continue;
      if (snapshot.callId === callId) return { runId: snapshot.runId, turn: 1 };
      if (snapshot.turnCallId === callId) return { runId: snapshot.runId, turn: snapshot.turns ?? 1 };
      const prior = history.index().find(ref => ref.callId === callId);
      if (prior) return { runId: snapshot.runId, turn: prior.turn };
      // A queued input keeps its item ID after acknowledgement. Its own receipt
      // takes precedence over both the pending entry and the enclosing turn.
      const input = delivery.inputs.findLast(item => !item.sourceRunId &&
        (item.id === `steer-${key}` || item.queuedItemId?.startsWith(queuePrefix)));
      const turn = input?.turn ?? snapshot.turns ?? 1;
      if (input && input.status !== 'prepared' && input.status !== 'accepted')
        return { runId: snapshot.runId, turn, delivery: input.status };
      const queued = snapshot.queuedPrompts?.find(item => item.id.startsWith(queuePrefix));
      if (input?.status === 'accepted' || queued) {
        const steered = input?.status === 'accepted' &&
          (input.id === `steer-${key}` || input.queuedItemId?.startsWith(queuePrefix + 'steer-'));
        return { runId: snapshot.runId, turn, delivery: steered ? 'steered' : 'queued' };
      }
      if (input || transcript.some(item => item.kind === 'status' && item.id.startsWith(`removed-${queuePrefix}`)))
        return { runId: snapshot.runId, turn, delivery: 'not_sent' };
    }
  }

  // Recheck synchronously after asynchronous preflight, including across runs.
  private newDeliveryKey(rec: MutableRunRecord, callId: string) {
    const { sessionId } = rec.snapshot;
    if (!sessionId || this.admittedCall(sessionId, callId)) throw new Error('Delivery already admitted');
    return deliveryKey(sessionId, callId);
  }

  enqueuePrompt(
    runId: string,
    item: { prompt: string; model?: string; effort?: string; images?: LocalAgentImageAttachment[]; notify?: boolean },
    tool?: { callId: string; action: 'steer' | 'enqueue' },
  ): LocalAgentQueuedPrompt | undefined {
    const rec = this.records.get(runId);
    if (!rec) return undefined;
    const list = rec.snapshot.queuedPrompts ?? [];
    if (item.prompt.length > MAX_QUEUE_CHARS || list.length >= MAX_QUEUED_PROMPTS_PER_RUN) return undefined;
    // The suffix distinguishes separate queue entries even after a removal.
    const prefix = tool ? `q-${this.newDeliveryKey(rec, tool.callId)}-${tool.action}` : 'q';
    const entry: LocalAgentQueuedPrompt = {
      id: `${prefix}-${randomUUID()}`,
      prompt: item.prompt,
      ...(item.images?.length ? { images: this.storeImages(runId, item.images) } : {}),
      createdAt: Date.now(),
      ...(item.model ? { model: item.model } : {}),
      ...(item.effort ? { effort: item.effort } : {}),
      ...(item.notify ? { notify: true } : {}),
    };
    this.replaceQueue(rec, [...list, entry], rec.snapshot.queuePaused);
    return { ...entry };
  }

  removeQueuedPrompt(runId: string, itemId: string): boolean {
    const rec = this.records.get(runId);
    if (!rec?.snapshot.queuedPrompts?.length) return false;
    const next = rec.snapshot.queuedPrompts.filter(item => item.id !== itemId);
    if (next.length === rec.snapshot.queuedPrompts.length) return false;
    this.replaceQueue(rec, next, rec.snapshot.queuePaused);
    return true;
  }

  clearQueuedPrompts(runId: string): void {
    const rec = this.records.get(runId);
    if (rec) this.replaceQueue(rec, []);
  }

  shiftQueuedPrompt(runId: string): LocalAgentQueuedPrompt | undefined {
    const rec = this.records.get(runId);
    if (!rec?.snapshot.queuedPrompts?.length || this.deliveryBlocker(runId)) return undefined;
    const [head, ...rest] = rec.snapshot.queuedPrompts;
    this.replaceQueue(rec, rest);
    return head ? { ...head } : undefined;
  }

  setQueuePaused(runId: string, paused: boolean): void {
    const rec = this.records.get(runId);
    if (rec?.snapshot.queuedPrompts?.length) this.replaceQueue(rec, rec.snapshot.queuedPrompts, paused);
  }

  private replaceQueue(rec: MutableRunRecord, items: LocalAgentQueuedPrompt[], paused = false) {
    const snapshot = rec.snapshot;
    const { runId, queuedPrompts, queuePaused } = snapshot;
    const removed = queuedPrompts?.filter(old => !items.some(item => item.id === old.id)) ?? [];
    if (removed.some(item => item.notify)) hydrateTranscript(rec);
    if (removed.length && rec.delivery.inputs.some(input => !input.sourceRunId && input.status === 'sending' &&
        removed.some(item => item.id === input.queuedItemId)))
      throw new Error('Queued prompt is already being sent');
    if (items.length) snapshot.queuedPrompts = items;
    else delete snapshot.queuedPrompts;
    if (this.deliveryBlocker(runId) || (paused && items.length)) snapshot.queuePaused = true;
    else delete snapshot.queuePaused;
    snapshot.updatedAt = Date.now();
    // A withdrawn tool call has no accepted input. Keep its cancellation in the
    // bounded transcript so replay cannot silently restore a deleted prompt.
    for (const item of removed) {
      if (item.notify) this.upsertTranscript(runId, {
        id: 'removed-' + item.id, kind: 'status', at: snapshot.updatedAt,
        title: 'Queued follow-up removed', tone: 'neutral',
      });
    }
    if (this.store && removed.length) this.pendingImagePrunes.add(runId);
    this.schedulePersist(runId, true);
    // A failed enqueue must never drain. Removals and pauses stay dirty for
    // retry, so image pruning waits for a successful manifest commit.
    const enablesDelivery = items.length > (queuedPrompts?.length ?? 0) || (items === queuedPrompts && !paused);
    if (enablesDelivery && (this.loadFailed || this.dirty.has(runId))) {
      if (queuedPrompts) snapshot.queuedPrompts = queuedPrompts;
      else delete snapshot.queuedPrompts;
      if (queuePaused) snapshot.queuePaused = true;
      if (this.store) this.pendingImagePrunes.add(runId);
      throw new Error('receipt_persistence_failed');
    }
    this.emitChange({ type: 'upsert', runId, ...(snapshot.sessionId && { sessionId: snapshot.sessionId }) }, true);
  }

  private withIndexWarning(stored: StoredTurn): LocalAgentTurnResult {
    // Stored telemetry must not escape through tool results or parent notices.
    const { telemetry: _checkpoint, ...result } = stored;
    if (!this.indexWarning) return result;
    return { ...result, persistenceWarning: [result.persistenceWarning, this.indexWarning].filter(Boolean).join(' ') };
  }

  cancel(runId: string, reason = 'Cancelled from UI', expectedTurn?: number): 'requested' | 'already-finished' | 'not-found' | 'turn-mismatch' {
    const rec = this.records.get(runId);
    if (!rec) return 'not-found';
    if (expectedTurn !== undefined && expectedTurn !== (rec.snapshot.turns ?? 1)) return 'turn-mismatch';
    if (!isLocalAgentRunLive(rec.snapshot.phase)) return 'already-finished';
    const cancelThisTurn = rec.cancel;
    if (!cancelThisTurn) return 'already-finished';
    if (rec.cancelling) return 'requested';
    rec.cancelling = true;
    rec.snapshot.cancelRequested = true;
    this.schedulePersist(runId, true);
    const now = Date.now();
    this.appendEvent(runId, 'phase', `Stopping (${reason})`);
    this.upsertTranscript(runId, {
      id: `phase-stopping-${now}`,
      kind: 'status',
      at: now,
      title: `Stopping (${reason})`,
      tone: 'warning',
    });
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    try {
      // A synchronous subscriber may already have finished/resumed the run.
      cancelThisTurn(reason);
    } catch { /* ignore producer cancel errors */ }
    return 'requested';
  }

  /** Keep independent run history and checkouts. Only the confirmed host owner is gone. */
  ownerDeleted(sessionId: string, prior?: SessionBinding): void {
    for (const [runId, rec] of this.records) {
      if (rec.snapshot.sessionId !== sessionId || rec.ownerDeleted) continue;
      if (prior && rec.binding && !sameBinding(rec.binding, prior)) continue;
      rec.ownerDeleted = true;
      if (this.store) this.dirty.add(runId);
      this.emitChange({ type: 'upsert', runId, sessionId }, true);
    }
    this.flushToDisk();
    if (!this.store) return;
    const edits: SessionEdits = new Map();
    for (const row of this.store.saved.values()) {
      if (row.owner !== sessionId || this.records.has(row.runId)) continue;
      const stored = this.store.readSession(row.runId);
      if (!stored || stored.ownerDeleted || (prior && stored.binding && !sameBinding(stored.binding, prior))) continue;
      edits.set(row.runId, { ...stored, ownerDeleted: true });
    }
    this.commitSessionEdits(edits);
  }

  get(runId: string, includeDetail = true, omitEvents = false): LocalAgentRunSnapshot | undefined {
    const rec = this.records.get(runId);
    return rec ? this.view(rec, includeDetail, omitEvents) : undefined;
  }

  hasWorktreeReader(runId: string, path: string) {
    for (const { snapshot } of this.records.values()) {
      if (snapshot.runId !== runId && isLocalAgentRunLive(snapshot.phase) &&
          (snapshot.inspectsRunId === runId || snapshot.verification?.sources.includes(runId) || snapshot.cwd === path)) return true;
    }
    return false;
  }

  hasOtherWorktreeOwner(runId: string, tree: LocalAgentWorktreeInfo) {
    for (const { snapshot } of this.records.values()) {
      const other = snapshot.worktree;
      if (snapshot.runId !== runId && other?.status === 'active' &&
          (other.path === tree.path || other.directoryIdentity === tree.directoryIdentity ||
            (other.repoRoot === tree.repoRoot && other.branch === tree.branch))) return true;
    }
    return false;
  }

  delete(runId: string): boolean {
    const rec = this.records.get(runId);
    if (!rec || this.imagePins.has(runId) || (rec.snapshot.worktree && (pendingPublication(rec.snapshot.worktree) || hasCheckoutBackups(rec.snapshot.worktree)))) return false;
    if (this.loadFailed || this.sessionLocks.has(runId) ||
        (rec.snapshot.worktree && this.hasCheckoutRecovery(rec.snapshot.worktree))) return false;
    this.commitSessionEdits(new Map([[runId, null]]));
    return true;
  }

  private readonly sessionLocks = new Set<string>();
  private readonly nativeInFlight = new Set<string>();

  private nativeBindingKey(binding?: SessionBinding) {
    if (binding && this.workspace)
      return createHash('sha256').update(this.workspace.bindings.key(binding)).digest('hex');
  }

  mayRetry(op: NativeOperation) {
    if (!op.owner || !op.bindingKey || this.loadFailed || !this.workspace || this.workspace.blocked(op.owner)) return false;
    const current = this.workspace.bindings.capture(op.owner);
    return this.nativeBindingKey(current) === op.bindingKey && !this.workspace.bindings.check(op.owner, current);
  }

  pendingNative() {
    return Array.from(this.store?.pendingNative.values() ?? []).filter(op => !this.nativeInFlight.has(op.id)).map(op => ({
      id: op.id, runId: op.descriptor.runId, agent: op.descriptor.agent!, action: op.action,
      ...(op.descriptor.accountId && { accountId: op.descriptor.accountId }), canRetry: this.mayRetry(op),
    }));
  }

  // Never replay a deletion on startup. Only the opaque receipt may be sent
  // back by the client, and the original owner must still hold its binding.
  claimNative(id: string, dismiss: boolean) {
    const op = this.store?.pendingNative.get(id);
    if (!op || this.loadFailed || this.nativeInFlight.has(id) || (!dismiss && !this.mayRetry(op)))
      throw new Error('native_unavailable');
    this.nativeInFlight.add(id);
    return op;
  }

  finishNative(ops: NativeOperation[], completed: Set<string>) {
    const removed = ops.filter(op => completed.has(op.descriptor.runId));
    for (const op of ops) this.nativeInFlight.delete(op.id);
    if (!removed.length || !this.store) return;
    for (const op of removed) this.store.pendingNative.delete(op.id);
    try { this.commitPending(); }
    catch (error) {
      for (const op of removed) this.store.pendingNative.set(op.id, op);
      throw error;
    }
  }

  private stageNative(rows: NativeDescriptor[], mode: 'archive' | 'delete' | 'none') {
    const ops: NativeOperation[] = [];
    if (!this.store || mode === 'none') return ops;
    for (const descriptor of rows) {
      const { agent, runId, threadId } = descriptor;
      if (!threadId || (agent !== 'codex' && agent !== 'agy')) continue;
      const record = this.records.get(runId) ?? this.store.readSession(runId);
      const owner = record?.snapshot.sessionId;
      const bindingKey = !record?.ownerDeleted && this.nativeBindingKey(record?.binding);
      ops.push({ id: randomUUID(), descriptor, action: agent === 'agy' ? 'delete' : mode,
        ...(owner && { owner }), ...(bindingKey && { bindingKey }) });
    }
    for (const op of ops) {
      this.nativeInFlight.add(op.id);
      this.store.pendingNative.set(op.id, op);
    }
    return ops;
  }

  hasNativeThread(matches: (row: LocalAgentRunSnapshot | SessionSummary) => boolean) {
    for (const { snapshot } of this.records.values()) if (matches(snapshot)) return true;
    for (const row of this.store?.saved.values() ?? []) if (matches(row)) return true;
    return false;
  }

  sessions() {
    return [...Array.from(this.records.values(), r => {
      const ownerState = this.ownerBlock(r);
      return { ...sessionSummary(r.snapshot, this.store?.storage(r.snapshot.runId)), ...(ownerState && { ownerState }) };
    }),
      ...Array.from(this.store?.saved.values() ?? [], row => ({ ...row }))];
  }

  /** Stream cold shards one at a time without reopening runs or changing hot retention. */
  *listSavedSnapshots(): IterableIterator<LocalAgentRunSnapshot | SessionSummary> {
    if (!this.store) return;
    for (const [id, summary] of this.store.saved) {
      let snapshot: LocalAgentRunSnapshot | undefined;
      try { snapshot = this.store.readSession(id)?.snapshot; }
      catch { /* A missing shard still has a manifest summary. */ }
      yield snapshot ?? { ...summary };
    }
  }

  // Read a cold receipt without reopening the run or evicting another session.
  sessionWorktree(runId: string) {
    return (this.records.get(runId)?.snapshot ?? this.store?.readSession(runId)?.snapshot)?.worktree;
  }

  worktreeInventoryRoots() {
    return new Set(Array.from(this.store?.retained.values() ?? [], item => item.repoRoot));
  }

  // Validate the selected shard and current in-memory indexes at the write boundary.
  // Never reread every cold transcript for each checkout in the daily sweep.
  assertCleanupOwner(item: WorktreeOwnerSelection, expected?: LocalAgentRunSnapshot) {
    const id = item.runId;
    if (this.loadFailed || this.store?.incomplete || this.store?.retained.has(item.path) ||
        (id && (this.sessionLocks.has(id) || this.deliveryBlocker(id)))) throw new Error('history_unavailable');
    const runs = Array.from(this.records.values(), r => r.snapshot);
    const shared = (path?: string, branch?: string, repo?: string) =>
      path === item.path || (!!item.branch && branch === item.branch && repo === item.repoRoot);
    for (const row of this.store?.saved.values() ?? []) {
      if (row.runId !== id && row.worktreeStatus !== 'handed_off' && shared(row.worktreePath, row.branch, row.project))
        throw new Error('shared');
    }
    for (const resource of this.store?.retained.values() ?? []) {
      if (shared(resource.path, resource.branch, resource.repoRoot)) throw new Error('shared');
    }
    for (const run of runs) {
      if (run.runId === id) continue;
      const tree = run.worktree;
      if ((tree && tree.status !== 'handed_off' && (shared(tree.path, tree.branch, tree.repoRoot) ||
          tree.directoryIdentity === item.directoryIdentity)) ||
          (isLocalAgentRunLive(run.phase) && run.cwd?.startsWith(item.path + sep))) throw new Error('shared');
    }
    const hot = id ? this.records.get(id) : undefined;
    const record = hot ?? (id ? this.store?.readSession(id) : undefined);
    if (record && !hot) {
      const row = this.store?.saved.get(record.snapshot.runId);
      if (!row || row.owner !== item.sessionId || row.turns !== item.runTurn || row.phase !== item.runPhase ||
          row.worktreePath !== item.path || row.branch !== item.branch || row.project !== item.repoRoot ||
          row.worktreeStatus !== item.worktreeStatus || row.archived || row.pending || row.recovery)
        throw new Error('history_unavailable');
      runs.push(record.snapshot);
    }
    if (!currentStorageOwner(item, runs)) throw new Error('selection_stale');
    if (!id) {
      if (this.recoveryCheck(item)) throw new Error('recovery_pending');
      return;
    }
    if (!record || !expected || record.ownerDeleted || expected.finishedAt !== record.snapshot.finishedAt ||
        !isDeepStrictEqual(expected.worktree, record.snapshot.worktree)) throw new Error('run_changed');
    // A missing historical binding must never turn a session task into an orphan.
    if (record.snapshot.sessionId !== undefined && (!record.binding || !record.snapshot.sessionId ||
        record.binding.header.id !== record.snapshot.sessionId || record.binding.header.createdAt > record.snapshot.startedAt))
      throw new Error('target_write_denied');
    this.assertRunPersisted(id);
  }

  // Read only the source shards named by the verification. Opening them as
  // sessions would evict other members of a batch larger than the hot cache.
  verificationSource(id: string, verificationId: string) {
    const verifier = this.records.get(verificationId);
    const hot = this.records.get(id);
    const source = hot ?? this.store?.readSession(id);
    const run = source?.snapshot, tree = run?.worktree;
    if (!verifier?.binding || !source?.binding || source.ownerDeleted || this.sessionLocks.has(id) ||
        !sameBinding(source.binding, verifier.binding) || !run || run.sessionId !== verifier.snapshot.sessionId ||
        run.phase !== 'completed' || run.queuedPrompts?.length || run.sessionArchived || !tree ||
        this.hasCheckoutRecovery(tree) || hasCheckoutBackups(tree)) throw new Error('receipt_changed');
    if (!hot) {
      const row = this.store?.saved.get(id);
      if (!row || row.owner !== run.sessionId || row.turns !== run.turns || row.phase !== run.phase ||
          row.worktreeStatus !== tree.status || row.worktreePath !== tree.path || row.branch !== tree.branch ||
          row.project !== tree.repoRoot || row.archived || row.pending || row.recovery)
        throw new Error('history_unavailable');
    }
    return hot ? cloneSnapshot(hot, false, true) : run;
  }

  // Publish the worktree and turn receipts in one manifest, preserving cold
  // membership. Stage cold edits before touching any hot history.
  updateVerificationReceipts(changes: { runId: string; worktree: LocalAgentWorktreeInfo }[]) {
    const edits: SessionEdits = new Map();
    const hot = [];
    for (const { runId, worktree } of changes) {
      const record = this.records.get(runId);
      const saved = record ? undefined : this.store?.readSession(runId);
      const run = record?.snapshot ?? saved?.snapshot;
      const receipt = worktree.agentMerge;
      if (!run || !receipt || this.sessionLocks.has(runId)) throw new Error('receipt_changed');
      const snapshot = { ...run, worktree, updatedAt: Date.now() };
      if (record) {
        hot.push({ record, receipt, previous: run.worktree!.agentMerge! });
        edits.set(runId, { snapshot });
      } else {
        const history = new LocalAgentTurnHistory(runId, this.storagePath, saved!.turnIndex);
        history.recordMerge(receipt);
        edits.set(runId, { ...saved, snapshot, turnIndex: history.index() });
      }
    }
    for (const { record, receipt } of hot) record.history.recordMerge(receipt);
    try { this.commitSessionEdits(edits); }
    catch (error) {
      for (const { record, previous } of hot) record.history.recordMerge(previous);
      throw error;
    }
  }

  markColdDirectoryRemoved(id: string, path: string) {
    const stored = this.store?.readSession(id);
    if (!stored || stored.snapshot.worktree?.path !== path || this.sessionLocks.has(id)) throw new Error('selection_stale');
    const snapshot = { ...stored.snapshot, worktree: { ...stored.snapshot.worktree, directoryRemovedAt: Date.now() } };
    this.commitSessionEdits(new Map([[id, { ...stored, snapshot }]]));
  }

  // Narrow shard reads using the cold path index. Do not load saved sessions
  // into the hot cache or issue orphan permissions after an incomplete read.
  worktreeInventory() {
    const runs = this.list(undefined, true);
    const cold = new Set<string>();
    let incomplete = this.loadFailed || !!this.store?.incomplete;
    for (const row of this.store?.saved.values() ?? []) {
      if (!row.branch && !row.worktreeStatus) continue;
      try {
        if (row.worktreePath && !lstatSync(row.worktreePath, { throwIfNoEntry: false })) continue;
        const run = this.store?.readSession(row.runId)?.snapshot;
        if (!run?.worktree || run.worktree.branch !== row.branch || run.worktree.repoRoot !== row.project ||
            row.worktreePath && row.worktreePath !== run.worktree.path) { incomplete = true; continue; }
        runs.push(run);
        cold.add(run.runId);
      } catch { incomplete = true; }
    }
    return { runs, cold, incomplete, retained: this.store?.retained ?? new Map<string, RetainedResource>() };
  }

  // Reload only a user-selected, previously settled run. Preserve the original
  // evidence, owner and turn references so all normal resume checks still run.
  openSession(runId: string) {
    if (this.sessionLocks.has(runId)) return;
    if (this.records.has(runId)) return this.get(runId, false);
    if (this.loadFailed || !this.store) return;
    const stored = this.store.readSession(runId);
    if (!stored || isLocalAgentRunLive(stored.snapshot.phase)) return;
    const delivery = restoreDelivery(stored.delivery, stored.snapshot, stored.snapshot);
    const { transcript = [], prompt, response, latestDeliveredCorrection, ...snapshot } = stored.snapshot;
    const history = new LocalAgentTurnHistory(runId, this.storagePath, stored.turnIndex, this.store.storage(runId));
    this.store.commit(new Set([runId]), () => ({ ...stored, delivery: encodeDelivery(delivery, snapshot) }));
    this.records.set(runId, {
      ...(stored.binding && { binding: stored.binding }), ...(stored.ownerDeleted && { ownerDeleted: true }),
      delivery,
      ...(stored.transcriptBlock && { deferred: { store: this.store, file: stored.transcriptBlock } }),
      snapshot, history, transcript, ...(prompt !== undefined && { prompt }),
      ...(response !== undefined && { response }), ...(latestDeliveredCorrection && { latestDeliveredCorrection }),
      nextSeq: snapshot.events.reduce((seq, item) => Math.max(seq, item.seq + 1), 1),
    });
    this.prune(runId);
    this.flushToDisk();
    this.emitChange({ type: 'upsert', runId, ...(snapshot.sessionId && { sessionId: snapshot.sessionId }) }, true);
    return this.get(runId, false);
  }

  private sessionBlocker(run: LocalAgentRunSnapshot, turn: number, forget: boolean, force = false): SessionBatchSkipReason | undefined {
    if ((run.turns ?? 1) !== turn) return 'stale';
    if (force && this.imagePins.has(run.runId)) return 'busy';
    if (isLocalAgentRunLive(run.phase)) return 'live';
    if (force) return;
    if (run.queuedPrompts?.length || (run.worktree && pendingPublication(run.worktree))) return 'pending';
    if (forget) {
      if (run.worktree && (hasCheckoutBackups(run.worktree) || this.hasCheckoutRecovery(run.worktree))) return 'recovery';
      if (run.worktree?.status === 'active') return 'active_worktree';
      if (hasOutstandingLocalAgentWork(run)) return 'pending';
      if (this.imagePins.has(run.runId)) return 'busy';
    }
  }

  private commitSessionEdits(edits: SessionEdits, preserveResources = true): number {
    if (!edits.size) return 0;
    const changes: LocalAgentTrackerChange[] = [];
    for (const [runId, edit] of edits) {
      const sessionId = this.records.get(runId)?.snapshot.sessionId ?? this.store?.saved.get(runId)?.owner;
      changes.push({ type: edit ? 'upsert' : 'delete', runId, ...(sessionId && { sessionId }) });
    }
    const keep: RetainedResource[] = [];
    if (this.store && preserveResources) {
      for (const [id, edit] of edits) {
        if (edit) continue;
        const tree = this.sessionWorktree(id);
        if (!tree || tree.status === 'handed_off' ||
            (tree.status === 'discarded' && !existsSync(tree.path) && tree.reconcileState !== 'missing')) continue;
        keep.push({ path: tree.path, repoRoot: tree.repoRoot, branch: tree.branch });
      }
    }
    const freedBytes = this.commitPending(edits, keep);
    for (const id of edits.keys()) {
      const timer = this.pendingNotifyTimers.get(id);
      if (timer) clearTimeout(timer);
      this.pendingNotifyTimers.delete(id);
    }
    this.dispatchChange(changes.length === 1 ? changes[0]! : { ...changes[0]!, batch: changes });
    return freedBytes;
  }

  // Read the actual shard for a cold selection without promoting it. The
  // summary index also protects branch-only peers whose directories are gone.
  private forceDeleteCandidate(runId: string, turn: number) {
    if (!this.store || this.loadFailed || this.store.incomplete) throw new Error('unreadable');
    const hot = this.records.get(runId);
    const record = hot ?? this.store.readSession(runId);
    if (!record) throw new Error('missing');
    const run = record.snapshot;
    const reason = this.sessionBlocker(run, turn, false);
    if (reason) throw new Error(reason);
    const tree = run.worktree;
    if (tree?.status !== 'active' || run.sessionArchived || !['completed', 'failed', 'killed'].includes(run.phase))
      throw new Error('unsupported');
    if (this.imagePins.has(runId) || hot?.cancelling) throw new Error('busy');
    if (run.pendingQuestion || run.resultPendingTurn === turn || tree.agentMerge?.status === 'processing')
      throw new Error('pending');
    if (hasCheckoutBackups(tree) || tree.agentMerge?.cleanup === 'partial' || tree.agentMerge?.recoveryError ||
        tree.directoryRemovedAt || tree.handedOffToRunId) throw new Error('recovery');
    if (tree.agentMerge || 'openCodeEdit' in tree || 'openCodeNative' in tree) throw new Error('unsafe');
    const delivery = hot?.delivery ?? restoreDelivery(record.delivery, run, { ...run });
    if (delivery.blocked || delivery.inputs.some(i => i.status === 'sending' || i.status === 'unknown'))
      throw new Error('recovery');
    const binding = record.binding;
    if (!run.sessionId || !Number.isSafeInteger(run.startedAt) || !binding || binding.header.id !== run.sessionId || record.ownerDeleted ||
        !this.workspace || this.workspace.blocked(run.sessionId)) throw new Error('unauthorized');
    if (!hot) {
      const row = this.store.saved.get(runId);
      if (!row || row.owner !== run.sessionId || row.turns !== turn || row.phase !== run.phase ||
          row.project !== tree.repoRoot || row.worktreePath !== tree.path || row.branch !== tree.branch ||
          row.worktreeStatus !== tree.status || row.archived !== !!run.sessionArchived) throw new Error('changed');
    }
    if (this.hasWorktreeReader(runId, tree.path)) throw new Error('shared');
    for (const { snapshot: other } of this.records.values()) {
      if (other.runId === runId) continue;
      if (other.worktree && other.worktree.status !== 'handed_off' &&
          (other.worktree.path === tree.path || other.worktree.branch === tree.branch ||
           other.worktree.directoryIdentity === tree.directoryIdentity)) throw new Error('shared');
      if (isLocalAgentRunLive(other.phase) && other.cwd?.startsWith(tree.path + sep)) throw new Error('shared');
    }
    for (const peer of this.store.saved.values()) {
      if (peer.runId !== runId && peer.worktreeStatus !== 'handed_off' &&
          (peer.worktreePath === tree.path || peer.branch === tree.branch)) throw new Error('shared');
    }
    for (const retained of this.store.retained.values()) {
      if (retained.path === tree.path || retained.branch === tree.branch) throw new Error('shared');
    }
    const version = createHash('sha256').update(JSON.stringify([binding, sessionSummary(run), run.updatedAt, tree])).digest('hex');
    return { run, version };
  }

  async forceDeleteSessions(input: ForceDeleteAction, host: ManualHost | undefined,
    busy: ReadonlySet<string>, keys: ReadonlySet<string>) {
    const forceItems: ForceDeleteItem[] = [];
    const seen = new Set<string>();
    for (const target of input.targets) {
      const { runId, turn } = target;
      if (seen.has(runId)) continue;
      seen.add(runId);
      const confirm = input.action === 'confirmForceDelete';
      const item: ForceDeleteItem = { runId, turn,
        ...(confirm && { recordDeleted: false, worktreeDeleted: false, branchDeleted: false }) };
      forceItems.push(item);
      if (busy.has(runId) || this.sessionLocks.has(runId)) { item.reason = 'busy'; continue; }
      this.sessionLocks.add(runId);
      try {
        if (!host || host.tracker !== this) throw new Error('unauthorized');
        const token = 'token' in target ? target.token : undefined;
        if (confirm ? !token : token !== undefined) throw new Error('stale');
        const { run, version } = this.forceDeleteCandidate(runId, turn);
        const current = () => {
          const next = this.forceDeleteCandidate(runId, turn);
          if (version !== next.version) throw new Error('changed');
          return next.run;
        };
        const receipt = await inspectOrDiscardSession(host, keys, run, version, current, input.mode, item, token);
        if (!confirm) continue;
        if (!receipt || (input.mode === 'discard' && !(item.worktreeDeleted && item.branchDeleted))) throw new Error('unsafe');
        receipt.guard();
        this.commitSessionEdits(new Map([[runId, null]]), input.mode === 'keep');
        item.recordDeleted = true;
        receipt.clearJournal?.();
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        item.reason = code === 'partial' || item.worktreeDeleted || item.branchDeleted ? 'partial' :
          code === 'target_write_denied' ? 'unauthorized' : code === 'branch_checked_out_elsewhere' ? 'branch_in_use' :
          code === 'run_busy' ? 'busy' : ['checkout_changed', 'selection_stale', 'target_changed'].includes(code) ? 'changed' :
          ['missing', 'stale', 'live', 'pending', 'busy', 'unreadable', 'recovery', 'unauthorized', 'shared',
            'changed', 'branch_in_use', 'unsupported'].includes(code) ? code : 'unsafe';
      } finally { this.sessionLocks.delete(runId); }
    }
    return { sessions: this.sessions(), forceItems };
  }

  async batchEditSessions(action: SessionBatchResult['action'], targets: Array<{ runId: string; turn: number }>,
    busy?: ReadonlySet<string>, force?: ForceForget, onlySettled = false,
    nativeMode: 'none' | 'archive' | 'delete' = 'none'): Promise<{ batch: SessionBatchResult; forgotten?: NativeDescriptor[]; ops?: NativeOperation[] }> {
    const batch: SessionBatchResult = { action, requested: 0, succeeded: 0, skipped: [], freedBytes: 0 };
    const forgotten: NativeDescriptor[] = [];
    const edits: SessionEdits = new Map();
    const seen = new Map<string, number>();
    const pending = new Map<string, ForgetCandidate>();
    if (force && action !== 'batchForget') throw new Error('invalid_session_action');
    for (const { runId, turn } of targets) {
      if (seen.has(runId)) continue;
      seen.set(runId, seen.size);
      const rec = this.records.get(runId);
      if (!rec && !this.store?.saved.has(runId)) {
        batch.skipped.push({ runId, reason: 'missing' });
        continue;
      }
      if (this.loadFailed || this.sessionLocks.has(runId) || busy?.has(runId)) {
        let reason: SessionBatchSkipReason = 'busy';
        if (!rec && busy?.has(runId)) {
          try { this.store?.readSession(runId); } catch { reason = 'unreadable'; }
        }
        batch.skipped.push({ runId, reason });
        continue;
      }
      let saved: StoredRun | undefined;
      try { if (!rec) saved = this.store?.readSession(runId); }
      catch { /* An unreadable shard cannot be safely modified. */ }
      const run = rec?.snapshot ?? saved?.snapshot;
      const reason = run && (this.sessionBlocker(run, turn, action === 'batchForget', !!force) ??
        (onlySettled && !canClearSettledRun(run) ? 'pending' : undefined));
      if (force && run && (!reason || reason === 'live')) {
        pending.set(runId, { run, turn, hot: !!rec, root: run.worktree?.repoRoot });
        continue;
      }
      if (!run || reason) {
        batch.skipped.push({ runId, reason: reason ?? 'unreadable' });
        continue;
      }
      if (action === 'batchForget') {
        edits.set(runId, null);
        forgotten.push(nativeDescriptor(run));
      } else {
        const archived = action === 'batchArchive';
        if (!!run.sessionArchived !== archived)
          edits.set(runId, { ...saved, snapshot: { ...run, sessionArchived: archived } });
      }
    }
    batch.requested = seen.size;
    // Hold every selected session lock through the single manifest commit.
    for (const id of pending.keys()) this.sessionLocks.add(id);
    try {
      if (force) {
        batch.freedWorktrees = await this.prepareForceForget(pending, force, edits, batch.skipped);
        // A pin can arrive while another checkout in the batch is being removed.
        for (const id of edits.keys()) {
          const candidate = pending.get(id)!;
          const reason = this.forceBlocker(candidate);
          if (reason) {
            edits.delete(id);
            batch.skipped.push({ runId: id, reason });
          } else forgotten.push(nativeDescriptor(candidate.run));
        }
        batch.skipped.sort((a, b) => seen.get(a.runId)! - seen.get(b.runId)!);
      }
      batch.succeeded = seen.size - batch.skipped.length;
      const ops = this.stageNative(forgotten, nativeMode);
      try { batch.freedBytes = this.commitSessionEdits(edits, !force); }
      catch (err) {
        for (const op of ops) {
          this.nativeInFlight.delete(op.id);
          this.store?.pendingNative.delete(op.id);
        }
        throw err;
      }
      return { batch, ...(forgotten.length && { forgotten }), ...(ops.length && { ops }) };
    } finally {
      for (const id of pending.keys()) this.sessionLocks.delete(id);
    }
  }

  private forceBlocker({ run, hot, turn, root }: ForgetCandidate): SessionBatchSkipReason | undefined {
    const current = hot ? this.records.get(run.runId)?.snapshot : run;
    if (!current) return 'missing';
    if (current !== run || current.worktree?.repoRoot !== root) return 'busy';
    return this.sessionBlocker(current, turn, true, true);
  }

  private async prepareForceForget(pending: Map<string, ForgetCandidate>, force: ForceForget,
    edits: SessionEdits, skipped: SessionBatchResult['skipped']) {
    // Start cancellations together so even a large batch has one bounded wait.
    const timedOut = new Set<string>();
    await Promise.all(Array.from(pending, async ([id, { run, turn }]) => {
      if (!isLocalAgentRunLive(run.phase)) return;
      if (run.queuedPrompts?.length) this.clearQueuedPrompts(id);
      if (!await force.cancelAndWait(id, turn).catch(() => false)) timedOut.add(id);
    }));

    let removed = 0;
    for (const [runId, candidate] of pending) {
      const reason = this.forceBlocker(candidate) ?? (timedOut.has(runId) ? 'live' : undefined);
      if (reason) {
        skipped.push({ runId, reason });
        continue;
      }
      try {
        if ((await force.removeWorktree(candidate.run, id => edits.has(id))).removed) removed++;
        edits.set(runId, null);
      } catch {
        skipped.push({ runId, reason: 'worktree_failed' });
      }
    }
    return removed;
  }

  async editSession<T>(runId: string, turn: number, edit: (run: LocalAgentRunSnapshot) =>
    Promise<{ result: T; title?: string; archived?: boolean; forget?: boolean }>) {
    if (this.sessionLocks.has(runId) || this.loadFailed) throw new Error('session_busy');
    const rec = this.records.get(runId);
    const saved = rec ? undefined : this.store?.readSession(runId);
    const run = rec?.snapshot ?? saved?.snapshot;
    if (!run || this.sessionBlocker(run, turn, false)) throw new Error('session_busy');
    this.sessionLocks.add(runId);
    try {
      const change = await edit(run);
      if (rec && (this.records.get(runId) !== rec || rec.snapshot !== run)) throw new Error('session_changed');
      const reason = this.sessionBlocker(run, turn, !!change.forget);
      if (reason) throw new Error(reason === 'active_worktree' ? reason : 'session_changed');
      const snapshot = { ...run, ...(change.title && { sessionTitle: change.title }),
        ...(change.archived !== undefined && { sessionArchived: change.archived }) };
      this.commitSessionEdits(new Map([[runId, change.forget ? null : { ...saved, snapshot }]]));
      return change.result;
    } finally { this.sessionLocks.delete(runId); }
  }

  hasSessionRuns(sessionId: string): boolean {
    for (const rec of this.records.values()) if (rec.snapshot.sessionId === sessionId && !this.ownerBlock(rec)) return true;
    return false;
  }

  list(sessionId?: string, omitEvents = false): LocalAgentRunSnapshot[] {
    return this.listMatching(run => !sessionId || run.sessionId === sessionId, !!sessionId, omitEvents);
  }

  listWorkingSet(sessionId: string): LocalAgentRunSnapshot[] {
    return this.listMatching(run => run.sessionId === sessionId && isLocalAgentRunInWorkingSet(run));
  }

  /** Retain closed delivery records for versioned notices, but skip ordinary history before cloning. */
  listDeliveryRuns(sessionId: string, createdAt: number): LocalAgentRunSnapshot[] {
    return this.listMatching(run => run.sessionId === sessionId && !run.sessionArchived &&
      (!createdAt || run.startedAt >= createdAt) && !!(run.worktree || run.deliveryGroup || run.verification));
  }

  private listMatching(matches: (run: LocalAgentRunSnapshot) => boolean, scoped = true, omitEvents = false): LocalAgentRunSnapshot[] {
    const items: LocalAgentRunSnapshot[] = [];
    for (const rec of this.records.values()) {
      if (!matches(rec.snapshot)) continue;
      const item = this.view(rec, false, omitEvents);
      if (!scoped || (item.sessionId && visibleInSession(item, item.sessionId))) items.push(item);
    }
    return items.sort(compareLocalAgentRuns);
  }

  /** A binding can change without any edit to a retained run. */
  refreshOwners(ids: ReadonlySet<string>): void {
    if (!this.listeners.size || this.disposed) return;
    const changes: LocalAgentTrackerChange[] = [];
    for (const [runId, { snapshot: { sessionId } }] of this.records) {
      if (sessionId && ids.has(sessionId)) changes.push({ type: 'upsert', runId, sessionId });
    }
    if (changes.length) this.dispatchChange(changes.length === 1 ? changes[0]! : { ...changes[0]!, batch: changes });
  }

  private keepSession(run: LocalAgentRunSnapshot) {
    return !!this.store && !!(run.deliveryGroup || run.verification || run.sessionArchived || run.sessionTitle ||
      (run.agent && run.threadId) || run.queuedPrompts?.length || this.deliveryBlocker(run.runId) || run.worktree?.agentMerge?.manual);
  }

  private keepHot(run: LocalAgentRunSnapshot) {
    // Restoring a session is a visibility edit, not a cold-cache load. Keep
    // outstanding work reachable on restore, even without a native thread.
    const tree = run.worktree;
    if (tree && (pendingPublication(tree) || hasCheckoutBackups(tree))) return true;
    // Unbound temporary records can leave the cache. Persist managed
    // checkout ownership so eviction never resets the retention clock.
    if (!run.sessionId && run.readOnly && tree?.status === 'active' && !tree.agentMerge &&
        !tree.reconcileState && !this.keepSession(run))
      return isLocalAgentRunLive(run.phase) || !!run.queuedPrompts?.length || !!run.pendingQuestion;
    return hasOutstandingLocalAgentWork(run);
  }

  private prune(protectId?: string): void {
    if (this.records.size <= MAX_RETAINED_RUNS) return;
    const settled = [...this.records.values()]
      .filter(rec => !rec.delivery.inputs.some(input => input.status === 'sending') && rec.snapshot.runId !== protectId && !this.sessionLocks.has(rec.snapshot.runId) &&
        !this.keepHot(rec.snapshot) && !this.imagePins.has(rec.snapshot.runId))
      .sort((a, b) => (a.snapshot.finishedAt ?? a.snapshot.updatedAt) - (b.snapshot.finishedAt ?? b.snapshot.updatedAt));
    const toEvict: MutableRunRecord[] = [];
    const keepBatch = new Map<string, MutableRunRecord>();
    while (this.records.size - toEvict.length > MAX_RETAINED_RUNS && settled.length > 0) {
      const oldest = settled.shift()!;
      const id = oldest.snapshot.runId;
      if (oldest.snapshot.worktree && this.hasCheckoutRecovery(oldest.snapshot.worktree)) continue;
      const tree = oldest.snapshot.worktree;
      const owned = tree?.directoryIdentity && !tree.directoryRemovedAt && (tree.status === 'active' || tree.status === 'merged');
      if (this.store && (owned || this.keepSession(oldest.snapshot))) {
        // A failed flush may still have expired turns awaiting publication.
        if (this.loadFailed || (this.indexWarning && this.dirty.has(id)) || oldest.history.hasPendingWrites()) continue;
        keepBatch.set(id, oldest);
      }
      toEvict.push(oldest);
    }
    if (this.store && keepBatch.size > 0) {
      try {
        this.store.commit(new Set(keepBatch.keys()), id => {
          const rec = keepBatch.get(id);
          return rec && storedRun(rec);
        }, true);
        for (const [id, rec] of keepBatch) {
          rec.history.discardExpired();
          this.dirty.delete(id);
          this.inFlightDirty.delete(id);
          this.pendingImagePrunes.delete(id);
          this.retryTurns.delete(id);
        }
      } catch (err) {
        console.warn(persistenceWarning('Could not save session', err));
        // Fall back to keeping un-persisted session records in memory.
        for (const id of keepBatch.keys()) {
          const idx = toEvict.findIndex(r => r.snapshot.runId === id);
          if (idx >= 0) toEvict.splice(idx, 1);
        }
      }
    }
    for (const oldest of toEvict) {
      const id = oldest.snapshot.runId;
      if (this.store && !keepBatch.has(id)) this.dirty.add(id);
      this.records.delete(id);
      this.emitChange({
        type: 'delete',
        runId: oldest.snapshot.runId,
        ...(oldest.snapshot.sessionId ? { sessionId: oldest.snapshot.sessionId } : {}),
      }, true);
      if (this.onRunEvicted && oldest.snapshot.worktree?.status === 'active') {
        try {
          this.onRunEvicted(cloneSnapshot(oldest, false));
        } catch { /* listener errors must not break prune */ }
      }
    }
  }
}

function markPendingResult(run: LocalAgentRunSnapshot) {
  if (run.sessionId && !run.pendingQuestion && (run.phase === 'completed' || run.phase === 'failed'))
    run.resultPendingTurn = run.turns ?? 1;
}

// Keep raw host call IDs out of UI-visible queue and transcript identifiers.
function deliveryKey(sessionId: string, callId: string) {
  return createHash('sha256').update(JSON.stringify([sessionId, callId])).digest('base64url');
}

function turnInput(rec: MutableRunRecord, turn: number) {
  return rec.delivery.inputs.findLast(item => !item.sourceRunId && item.turn === turn && item.kind !== 'steer');
}

function latestCorrection(delivery: RunDelivery) {
  return delivery.inputs.findLast(item => item.kind !== 'original' && item.status === 'accepted' && item.prompt?.trim())?.prompt;
}

function updateCorrection(rec: MutableRunRecord) {
  const latest = latestCorrection(rec.delivery);
  if (latest) rec.latestDeliveredCorrection = clipBounded(latest, MAX_PROMPT_CHARS);
}

function hydrateTranscript(rec: MutableRunRecord) {
  if (!rec.deferred) return;
  const { store, file } = rec.deferred;
  rec.transcript = store.restoreTranscript(rec.snapshot.runId, file, rec.transcript);
  delete rec.transcriptIndexById;
  delete rec.deferred;
}

function storedRun(rec: MutableRunRecord): StoredRun {
  // A metadata-only edit may preserve the exact deferred block unchanged.
  const snapshot = cloneSnapshot(rec, true, false, true);
  return { snapshot, ...(rec.deferred && { transcriptBlock: rec.deferred.file }), turnIndex: rec.history.index(), delivery: encodeDelivery(rec.delivery, snapshot),
    ...(rec.binding && { binding: rec.binding }), ...(rec.ownerDeleted && { ownerDeleted: true }) };
}

function cloneSnapshot(rec: MutableRunRecord, includeDetail: boolean, omitEvents = false, forStorage = false): LocalAgentRunSnapshot {
  if (includeDetail && !forStorage) hydrateTranscript(rec);
  const { taskReport, routeDecision, ...snapshot } = rec.snapshot;
  const decision = routeDecision && readRouteDecision(routeDecision);
  return {
    ...snapshot,
    ...(decision && { routeDecision: decision }),
    ...(includeDetail && taskReport ? { taskReport: structuredClone(taskReport) } : {}),
    ...(snapshot.memoryCandidates ? { memoryCandidates: structuredClone(snapshot.memoryCandidates) } : {}),
    ...(snapshot.pendingQuestion ? { pendingQuestion: deepCloneJson(snapshot.pendingQuestion) } : {}),
    ...(snapshot.receipt ? { receipt: structuredClone(snapshot.receipt) } : {}),
    ...(snapshot.evidence ? { evidence: deepCloneJson(snapshot.evidence) } : {}),
    ...(snapshot.review ? { review: deepCloneJson(snapshot.review) } : {}),
    ...(snapshot.telemetry && { telemetry: structuredClone(snapshot.telemetry) }),
    ...(snapshot.usage ? { usage: deepCloneJson(snapshot.usage) } : {}),
    ...(snapshot.verification && { verification: structuredClone(snapshot.verification) }),
    ...(snapshot.worktree ? { worktree: deepCloneJson(snapshot.worktree) } : {}),
    ...(snapshot.delegatedContext ? { delegatedContext: deepCloneJson(snapshot.delegatedContext) } : {}),
    ...(snapshot.memoryToolNames ? { memoryToolNames: [...snapshot.memoryToolNames] } : {}),
    ...(snapshot.readPaths ? { readPaths: [...snapshot.readPaths] } : {}),
    ...(snapshot.appliedPolicy ? {
      appliedPolicy: {
        ...snapshot.appliedPolicy,
        additionalReadRoots: [...snapshot.appliedPolicy.additionalReadRoots],
      },
    } : {}),
    ...(snapshot.queuedPrompts?.length ? { queuedPrompts: snapshot.queuedPrompts.map(item => ({ ...item })) } : {}),
    canResume: !rec.ownerDeleted && !snapshot.sessionArchived && canResumeLocalAgentRun(snapshot),
    events: omitEvents ? [] : snapshot.events.map(e => ({ ...e })),
    ...(includeDetail ? {
      ...(rec.latestDeliveredCorrection ? { latestDeliveredCorrection: rec.latestDeliveredCorrection } : {}),
      ...(rec.prompt !== undefined ? { prompt: rec.prompt } : {}),
      ...(rec.response !== undefined ? { response: rec.response } : {}),
      transcript: rec.transcript.map(item => ({ ...item })),
    } : {}),
  };
}
