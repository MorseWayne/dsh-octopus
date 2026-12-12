import { assessLocalDelivery, type LocalTaskReport, type LocalTurnReceipt } from '../../core/local-turn-receipt.ts';
import { z } from 'zod';
import { focuses, workloads } from '../../core/reviewed-routing.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync, openSync, closeSync, fstatSync, readdirSync, constants } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import {
  LOCAL_AGENT_CANCEL_PATH,
  LOCAL_AGENT_DELETE_PATH,
  LOCAL_AGENT_START_PATH, LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_IMAGE_PATH,
  type LocalAgentStartRequest, type LocalAgentPreviewRequest, type LocalAgentPreviewSelection,
  LOCAL_AGENT_DIFF_PATH,
  LOCAL_AGENT_DISCARD_PATH,
  LOCAL_AGENT_HANDOFF_PATH,
  LOCAL_AGENT_SMART_MERGE_PATH, type SmartMergeItem, type SmartMergeDecision, LOCAL_AGENT_MERGE_PATH, LOCAL_AGENT_PREFLIGHT_PATH, LOCAL_AGENT_PREPARE_CONFLICT_PATH,
  type WorktreeMergePreflight, type WorktreeConflictPreparation, type WorktreeConflictSummary,
  LOCAL_AGENT_QUEUE_PATH,
  LOCAL_AGENT_RESUME_PATH,
  LOCAL_AGENT_RUNS_PATH,
  LOCAL_AGENT_STREAM_PATH,
  LOCAL_AGENT_WORKTREES_CLEANUP_PATH,
  LOCAL_AGENT_WORKTREES_PATH,
  LOCAL_AGENT_WORKTREES_RECONCILE_PATH,
  finalWorktreeReceipt,
  canResumeLocalAgentRun,
  isEmptyCleanedWorktree,
  isLocalAgentRunLive,
  validateLocalAgentImages,
  validateLocalAgentImageRef,
  MAX_LOCAL_AGENT_IMAGE_BYTES,
  type LocalAgentImageAttachment,
  safeSlice,
  truncateRunText,
  type LocalAgentDiffResponse,
  type LocalAgentFileDiffResponse,
  type LocalAgentQueuedPrompt,
  type LocalAgentRunEvent,
  type LocalAgentRunEventKind,
  type LocalAgentRunPhase,
  type LocalAgentRunReviewInfo,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
  type LocalAgentWorktreeInfo,
  type WorktreeCleanupResult,
  type WorktreeStorageSnapshot,
} from '../../core/local-agent-runs.ts';
import { isDelegatedApprovalPolicy, isLocalAgentId, type LocalAgentId, type TaskConstraints, type DelegatedApprovalPolicy } from '../../core/local-agents.ts';
import { LocalAgentTurnHistory, persistenceWarning, type LocalAgentTurnResult } from './local-agent-turn-history.ts';
import { LocalAgentRunStore } from './local-agent-run-store.ts';
import type { WorktreeMergeOptions, WorktreeMergeResult } from './local-agent-worktree.ts';
import { localAgentFetchRegistry } from './local-agent-fetch.ts';

export type { LocalAgentTurnResult } from './local-agent-turn-history.ts';

const MAX_RETAINED_RUNS = 40;
const MAX_QUEUED_PROMPTS_PER_RUN = 20;
const MAX_EVENTS_PER_RUN = 60;
const MAX_TRANSCRIPT_ITEMS = 240;
const MAX_PROMPT_CHARS = 64 * 1024;
const MAX_RESPONSE_CHARS = 16 * 1024; // UI detail only; never used for turn results.
const MAX_RESPONSE_PREVIEW_CHARS = 1200;
const MAX_EVENT_SUMMARY_CHARS = 180;
const MAX_EVENT_DETAIL_CHARS = 500;
const PERSIST_DEBOUNCE_MS = 350;
const STREAM_NOTIFY_THROTTLE_MS = 80;
const SSE_HEARTBEAT_MS = 20_000;
const noStore = { 'cache-control': 'no-store' };

interface MutableRunRecord {
  snapshot: LocalAgentRunSnapshot;
  history: LocalAgentTurnHistory;
  transcript: LocalAgentTranscriptItem[];
  prompt?: string;
  response?: string;
  latestDeliveredCorrection?: string;
  nextSeq: number;
  cancelling?: boolean;
  cancel?: ((reason?: string) => void) | undefined;
}

export interface StartTrackedRunInput {
  requireTaskReport?: boolean;
  sessionId?: string;
  callId?: string;
  background: boolean;
  category: string;
  description: string;
  prompt?: string;
  images?: LocalAgentImageAttachment[];
  readOnly: boolean;
  readPaths?: string[];
  cwd?: string;
  cwdIdentity?: string;
  worktree?: LocalAgentWorktreeInfo;
  handoffFromRunId?: string;
  agent?: LocalAgentId;
  agentLabel?: string;
  accountId?: string;
  routeSummary?: string;
  model?: string;
  effort?: string | null;
  cliModel?: string;
  cliEffort?: string;
}

export interface LocalAgentTrackerChange {
  type: 'upsert' | 'delete';
  runId: string;
  sessionId?: string;
}

export interface LocalAgentResumeOptions {
  images?: LocalAgentImageAttachment[];
  readPaths?: string[];
  requireTaskReport?: boolean;
  approvalPolicy?: DelegatedApprovalPolicy;
  accountId?: string;
  constraints?: TaskConstraints;
  model?: string;
  effort?: string;
  fast?: boolean;
}

export interface LocalAgentQueueRequest {
  action: 'enqueue' | 'remove' | 'clear' | 'resume-queue' | 'steer';
  itemId?: string;
  prompt?: string;
  images?: LocalAgentImageAttachment[];
  model?: string;
  effort?: string;
}

export interface LocalAgentHandoffRequest {
  requireTaskReport?: boolean;
  accountId?: string;
  targetAgent: LocalAgentId;
  model?: string;
  effort?: string;
  prompt?: string;
  shareWorktree?: boolean;
  approvalPolicy?: DelegatedApprovalPolicy;
}

export interface LocalAgentRouteActions {
  delete?: (runId: string, options?: { discardWorktree?: boolean; onlySettled?: boolean }) => Promise<{ ok: true; runId: string } | { ok: false; status: number; error: string }>;
  start?: (req: LocalAgentStartRequest) => Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }>;
  preview?: (req: LocalAgentPreviewRequest) => Promise<{ ok: true; selection: LocalAgentPreviewSelection } | { ok: false; refused: true; error: string }>;
  resume?: (runId: string, prompt: string, options?: LocalAgentResumeOptions) => Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }>;
  queue?: (runId: string, req: LocalAgentQueueRequest) => Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }>;
  handoff?: (runId: string, req: LocalAgentHandoffRequest) => Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }>;
  fileDiff?: (runId: string, path: string, options: { force: boolean }) => Promise<{ ok: true; diff: LocalAgentFileDiffResponse } | { ok: false; status: number; error: string }>;
  diff?: (runId: string, options?: { mode?: 'summary' | 'full' }) => Promise<{ ok: true; diff: LocalAgentDiffResponse } | { ok: false; status: number; error: string }>;
  preflight?: (runId: string, options?: WorktreeMergeOptions) => Promise<{ ok: true; preflight: WorktreeMergePreflight } | { ok: false; status: number; error: string }>;
  prepareConflict?: (runId: string) => Promise<(WorktreeConflictPreparation & { run: LocalAgentRunSnapshot }) | { ok: false; status: number; error: string }>;
  smartMergeDecision?: (request: SmartMergeDecision) => Promise<{ ok: true; item: SmartMergeItem } | { ok: false; error: string }>;
  smartMerge?: (sessionId: string) => Promise<{ ok: true; items: SmartMergeItem[] }>;
  merge?: (runId: string, options?: WorktreeMergeOptions) => Promise<{ ok: true; result: WorktreeMergeResult; run?: LocalAgentRunSnapshot } | { ok: false; status: number; error: string; conflict?: boolean; conflicts?: WorktreeConflictSummary; alreadyMerged?: boolean; code?: string; run?: LocalAgentRunSnapshot }>;
  discard?: (runId: string) => Promise<{ ok: true; run?: LocalAgentRunSnapshot } | { ok: false; status: number; error: string }>;
  worktrees?: () => Promise<{ ok: true; snapshot: WorktreeStorageSnapshot } | { ok: false; status: number; error: string }>;
  reconcileWorktrees?: (options?: { runId?: string; autoClean?: boolean }) => Promise<
    | { ok: true; reconciled: number; cleaned: string[]; snapshot: WorktreeStorageSnapshot }
    | { ok: false; status: number; error: string }
  >;
  cleanupWorktrees?: (options: { mode: 'safe' } | { mode: 'selected'; ids: string[] }) => Promise<WorktreeCleanupResult & { status?: number }>;
}

export interface LocalAgentTrackerOptions {
  storagePath?: string;
  onRunSettled?: (snapshot: LocalAgentRunSnapshot) => LocalAgentWorktreeInfo['agentMerge'] | void;
  onRunEvicted?: (snapshot: LocalAgentRunSnapshot) => void;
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
  private readonly records = new Map<string, MutableRunRecord>();
  private readonly imagePins = new Map<string, Map<string, number>>();
  private readonly listeners = new Set<(change: LocalAgentTrackerChange) => void>();
  private readonly pendingNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly storagePath: string | undefined;
  private readonly onRunSettled: ((snapshot: LocalAgentRunSnapshot) => LocalAgentWorktreeInfo['agentMerge'] | void) | undefined;
  private readonly onRunEvicted: ((snapshot: LocalAgentRunSnapshot) => void) | undefined;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly store?: LocalAgentRunStore;
  private readonly dirty = new Set<string>();
  private readonly pendingImagePrunes = new Set<string>();
  private readonly retryTurns = new Set<string>();
  private loadFailed = false;
  private indexWarning: string | undefined;

  constructor(options?: LocalAgentTrackerOptions) {
    this.onRunSettled = options?.onRunSettled;
    this.onRunEvicted = options?.onRunEvicted;
    if (options?.storagePath) {
      this.storagePath = options.storagePath;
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
    rmSync(join(dirname(this.storagePath), 'images', runId), { recursive: true, force: true });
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
    try { for (const name of readdirSync(dir)) { const match = /^([a-f0-9]{32})\.(png|jpg|gif|webp)$/.exec(name); if (match && !ids.has(match[1])) rmSync(join(dir, name), { force: true }); } } catch { /* Cleanup is best effort. */ }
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
    if (!this.store) return;
    this.dirty.add(runId);
    if (immediate) {
      this.flushToDisk();
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flushToDisk();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref();
  }

  flushToDisk(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.store || this.loadFailed) return;
    for (const id of this.retryTurns) {
      const history = this.records.get(id)?.history;
      if (history?.retryPendingWrites()) this.dirty.add(id);
      if (!history?.hasPendingWrites()) this.retryTurns.delete(id);
    }
    if (!this.dirty.size) return;
    try {
      this.store.commit(this.dirty, id => {
        const rec = this.records.get(id);
        if (rec?.history.hasPendingWrites()) this.retryTurns.add(id);
        return rec && { snapshot: cloneSnapshot(rec, true), turnIndex: rec.history.index() };
      });
      for (const id of this.dirty) {
        const rec = this.records.get(id);
        const pruneImages = this.pendingImagePrunes.delete(id);
        if (rec) {
          rec.history.discardExpired();
          if (pruneImages) this.pruneImages(id);
        } else {
          new LocalAgentTurnHistory(id, this.storagePath).discard();
          try { this.deleteImages(id); } catch { /* Cleanup is best effort. */ }
        }
      }
      this.dirty.clear();
      this.indexWarning = undefined;
    } catch (err) {
      const warning = persistenceWarning('Could not persist the run index', err);
      if (warning !== this.indexWarning) console.warn(warning);
      this.indexWarning = warning;
    }
  }

  assertRunPersisted(runId: string): void {
    if (this.dirty.has(runId)) this.flushToDisk();
    if (this.loadFailed || this.dirty.has(runId)) throw new Error('receipt_persistence_failed');
  }

  private loadFromDisk(): void {
    if (!this.store) return;
    try {
      const parsed = this.store.load();
      const now = Date.now();
      for (const { snapshot: item, turnIndex } of parsed.runs) {
        if (!item || typeof item !== 'object' || typeof item.runId !== 'string' || !item.runId) continue;
        if (item.turns !== undefined && (!Number.isSafeInteger(item.turns) || item.turns < 1)) continue;
        const cleanRefs = (images: LocalAgentImageAttachment[] | undefined) => (Array.isArray(images) ? images.map(validateLocalAgentImageRef).filter((image): image is LocalAgentImageAttachment => !!image) : []);
        const transcript: LocalAgentTranscriptItem[] = Array.isArray(item.transcript)
          ? item.transcript.map(entry => entry.kind === 'user' ? { ...entry, images: cleanRefs(entry.images) } : { ...entry })
          : [];
        const events: LocalAgentRunEvent[] = Array.isArray(item.events)
          ? item.events.map(e => ({ ...e }))
          : [];
        const wasLive = isLocalAgentRunLive(item.phase);
        const history = new LocalAgentTurnHistory(item.runId, this.storagePath, turnIndex);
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
        if (wasLive) delete snapshot.responsePreview;
        if (snapshot.worktree && committed?.agentMerge?.rootReview && committed.agentMerge.turn === (snapshot.turns ?? 1))
          snapshot.worktree.agentMerge = committed.agentMerge;
        if (committed?.taskReport) snapshot.taskReport = committed.taskReport;
        if (committed?.evidence) snapshot.evidence = committed.evidence;
        if (committed?.error) snapshot.error = truncateRunText(committed.error, MAX_EVENT_DETAIL_CHARS);
        if (committed?.response) snapshot.responsePreview = truncateRunText(committed.response, MAX_RESPONSE_PREVIEW_CHARS);

        const interrupted = snapshot.worktree?.agentMerge;
        if (wasLive && !committed && snapshot.worktree && interrupted?.rootReview && interrupted.stage === 'resolving') {
          snapshot.worktree.agentMerge = { ...interrupted, status: 'needs_attention', stage: 'awaiting_decision',
            outcome: 'blocked', reason: 'repair_interrupted', progress: [...(interrupted.progress ?? []),
              { at: now, step: 'exception', reason: 'repair_interrupted', detail: restartDetail }] };
        }
        if (snapshot.worktree?.agentMerge?.status === 'processing' && !snapshot.worktree.agentMerge.rootReview && snapshot.worktree.agentMerge.stage !== 'syncing_checkout' &&
            !(snapshot.worktree.agentMerge.stage === 'merging' && snapshot.worktree.agentMerge.plannedCommit)) {
          snapshot.worktree.agentMerge = { ...snapshot.worktree.agentMerge, status: 'needs_attention', actor: 'host', reason: 'review_interrupted',
            suggestedAction: 'Inspect the target and retained checkout before starting a new review.',
            ...(snapshot.worktree.agentMerge.stage && { stage: 'awaiting_decision', outcome: 'blocked', decisionToken: randomUUID() }) };
          this.dirty.add(item.runId);
        }
        if (snapshot.worktree) snapshot.worktree = finalWorktreeReceipt(snapshot.worktree);
        if (snapshot.worktree?.agentMerge) history.recordMerge(snapshot.worktree.agentMerge);
        if (wasLive || parsed.version !== 3) this.dirty.add(item.runId);
        this.records.set(item.runId, {
          snapshot,
          history,
          transcript,
          ...(typeof item.latestDeliveredCorrection === 'string' ? { latestDeliveredCorrection: item.latestDeliveredCorrection } : {}),
          ...(typeof item.prompt === 'string' ? { prompt: item.prompt } : {}),
          ...(!wasLive && typeof item.response === 'string' ? { response: item.response } : {}),
          ...(committed?.response !== undefined ? { response: clipBounded(committed.response, MAX_RESPONSE_CHARS) } : {}),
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

  start(input: StartTrackedRunInput): string {
    const now = Date.now();
    const runId = `lar-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const clippedPrompt = input.prompt ? clipBounded(input.prompt, MAX_PROMPT_CHARS) : undefined;
    const images = input.images?.length ? this.storeImages(runId, input.images) : [];
    try { if (images.length) this.resolveImages(runId, images, input.agent === 'agy'); }
    catch (error) { try { this.deleteImages(runId); } catch { /* preserve resolution error */ } throw error; }
    const snapshot: LocalAgentRunSnapshot = {
      runId,
      ...(input.callId ? { callId: input.callId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      background: input.background,
      ...(input.requireTaskReport ? { requireTaskReport: true } : {}),
      category: input.category,
      description: truncateRunText(input.description, 200),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.routeSummary ? { routeSummary: input.routeSummary } : {}),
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
      ...(input.handoffFromRunId ? { handoffFromRunId: input.handoffFromRunId } : {}),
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
    const previousOwner = input.handoffFromRunId && input.worktree ? this.records.get(input.handoffFromRunId) : undefined;
    const previousSnapshot = previousOwner?.snapshot;
    if (input.handoffFromRunId && input.worktree) {
      if (!previousOwner || !previousSnapshot || isLocalAgentRunLive(previousSnapshot.phase) ||
          previousSnapshot.sessionId !== input.sessionId || previousSnapshot.worktree?.status !== 'active' ||
          previousSnapshot.worktree.path !== input.worktree.path || previousSnapshot.worktree.branch !== input.worktree.branch)
        throw new Error('The source no longer owns the active worktree');
      previousOwner.snapshot = { ...previousSnapshot, updatedAt: now, canResume: false,
        worktree: { ...previousSnapshot.worktree, status: 'handed_off', handedOffToRunId: runId } };
    }
    this.records.set(runId, {
      snapshot,
      history: new LocalAgentTurnHistory(runId, this.storagePath),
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
    this.prune(input.handoffFromRunId);
    this.emitChange({
      type: 'upsert',
      runId,
      ...(snapshot.sessionId ? { sessionId: snapshot.sessionId } : {}),
    }, true);
    this.flushToDisk();
    return runId;
  }

  // Admission and queueing happen before the executor accepts a follow-up.
  // Record only confirmed input, and never overwrite a later in-turn steer.
  confirmTurnPrompt(runId: string, turn: number): void {
    if (turn < 2) return;
    const rec = this.records.get(runId);
    if (!rec || rec.snapshot.turns !== turn) return;
    const last = rec.transcript.findLast(item => item.kind === 'user' && item.turn === turn);
    if (last?.kind === 'user' && last.id === `user-turn-${turn}` && last.text.trim()) {
      rec.latestDeliveredCorrection = last.text;
      this.schedulePersist(runId);
    }
  }

  handoffCorrection(runId: string): string | undefined {
    const rec = this.records.get(runId);
    if (!rec) return;
    if (rec.latestDeliveredCorrection) return rec.latestDeliveredCorrection;
    // Recover confirmed input from older indexes that predate the retained field.
    const completed = new Set(rec.history.index().filter(ref => ref.status === 'completed').map(ref => ref.turn));
    if (rec.snapshot.phase === 'completed') completed.add(rec.snapshot.turns ?? 1);
    const last = rec.transcript.findLast(item => item.kind === 'user' && item.text.trim() &&
      (/^steer-\d+$/.test(item.id) || (item.turn && item.turn > 1 && item.id === `user-turn-${item.turn}` && completed.has(item.turn))));
    return last?.kind === 'user' ? last.text : undefined;
  }

  prepareResume(runId: string, prompt: string, {
    recreated, queuedItemId, images, callId, requireTaskReport, resolution, turnMeta,
  }: {
    resolution?: NonNullable<LocalAgentWorktreeInfo['agentMerge']>;
    callId?: string | undefined;
    requireTaskReport?: boolean | undefined;
    recreated?: LocalAgentWorktreeInfo | undefined;
    queuedItemId?: string | undefined;
    images?: LocalAgentImageAttachment[] | undefined;
    turnMeta?: Pick<LocalAgentRunSnapshot, 'model' | 'effort' | 'cliModel' | 'cliEffort' | 'readPaths' | 'evidence' | 'routeSummary' | 'readOnly'>;
  } = {}): { turn: number; snapshot: LocalAgentRunSnapshot } | undefined {
    const rec = this.records.get(runId);
    if (!rec) return undefined;
    if (isLocalAgentRunLive(rec.snapshot.phase)) return undefined;
    const worktree = rec.snapshot.worktree;
    if (recreated) {
      if (!worktree || !isEmptyCleanedWorktree(worktree)) return undefined;
    } else if (worktree && worktree.status !== 'active') return undefined;
    if (queuedItemId && !rec.snapshot.queuedPrompts?.some(item => item.id === queuedItemId)) return undefined;
    const now = Date.now();
    const nextTurn = (rec.snapshot.turns ?? 1) + 1;
    if (!Number.isSafeInteger(nextTurn)) return undefined;
    const clippedPrompt = clipBounded(prompt, MAX_PROMPT_CHARS);
    const storedImages = images?.length ? this.storeImages(runId, images) : [];
    if (queuedItemId) {
      rec.snapshot.queuedPrompts = rec.snapshot.queuedPrompts!.filter(item => item.id !== queuedItemId);
      if (!rec.snapshot.queuedPrompts.length) {
        delete rec.snapshot.queuedPrompts;
        delete rec.snapshot.queuePaused;
      }
    }
    if (recreated) {
      rec.snapshot.worktree = { ...recreated };
      rec.snapshot.cwd = recreated.path;
      rec.transcript.push({
        id: `worktree-recreated-${nextTurn}`, kind: 'status', at: now, tone: 'neutral',
        title: 'Recreated the isolated worktree after empty cleanup', detail: recreated.path,
      });
    }
    delete rec.snapshot.receipt;
    delete rec.snapshot.taskReport;
    delete rec.snapshot.readPaths;
    if (rec.snapshot.worktree) {
      if (resolution) {
        rec.history.recordMerge({ ...resolution, status: 'needs_attention', stage: 'complete' });
        rec.snapshot.worktree.agentMerge = { ...resolution, turn: nextTurn };
      } else delete rec.snapshot.worktree.agentMerge;
    }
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
    delete rec.snapshot.responsePreview;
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
      'requireTaskReport' | 'evidence' | 'accountId' | 'routeSummary' | 'background' | 'jobId' | 'agent' | 'agentLabel' | 'model' | 'effort' | 'cliModel' | 'cliEffort' | 'selectionMode' | 'cwd' | 'readOnly' | 'readPaths' | 'threadId' | 'usage' | 'continuationMode' | 'fastApplied'
    >> & { review?: LocalAgentRunReviewInfo; worktree?: LocalAgentWorktreeInfo },
  ): void {
    const rec = this.records.get(runId);
    if (!rec) return;
    if (patch.agent && patch.agent !== rec.snapshot.agent) delete rec.snapshot.accountId;
    const accountChanged = patch.accountId !== undefined && patch.accountId !== rec.snapshot.accountId;
    if (accountChanged) delete rec.snapshot.threadId;
    const identityChanged = (patch.threadId && patch.threadId !== rec.snapshot.threadId)
      || (patch.agent && patch.agent !== rec.snapshot.agent);
    Object.assign(rec.snapshot, patch);
    if (patch.worktree) rec.snapshot.worktree = { ...patch.worktree };
    rec.snapshot.canResume = canResumeLocalAgentRun(rec.snapshot);
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    });
    this.schedulePersist(runId, Boolean(patch.worktree || identityChanged || accountChanged));
  }

  updateWorktree(runId: string, worktree: LocalAgentWorktreeInfo): LocalAgentRunSnapshot | undefined {
    const rec = this.records.get(runId);
    if (!rec) return undefined;
    worktree = finalWorktreeReceipt(worktree);
    rec.snapshot.worktree = { ...worktree };
    if (worktree.agentMerge) rec.history.recordMerge(worktree.agentMerge);
    rec.snapshot.canResume = canResumeLocalAgentRun(rec.snapshot);
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId, true);
    return cloneSnapshot(rec, true);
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
    const normalizedItem: LocalAgentTranscriptItem = item.kind === 'message'
      ? { ...item, text: clipBounded(item.text, MAX_RESPONSE_CHARS) }
      : item.kind === 'user' && item.images?.length ? { ...item, images: this.storeImages(runId, item.images) } : { ...item };

    if (item.kind === 'user' && /^steer-\d+$/.test(item.id) && item.text.trim())
      rec.latestDeliveredCorrection = clipBounded(item.text, MAX_PROMPT_CHARS);
    const idx = rec.transcript.findIndex(existing => existing.id === normalizedItem.id);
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
        rec.transcript[idx] = {
          ...prev,
          ...normalizedItem,
          startedAt: prev.startedAt,
          text: normalizedItem.text || prev.text,
        };
      } else {
        rec.transcript[idx] = normalizedItem;
      }
    } else {
      rec.transcript.push(normalizedItem);
      if (rec.transcript.length > MAX_TRANSCRIPT_ITEMS) {
        rec.transcript.splice(0, rec.transcript.length - MAX_TRANSCRIPT_ITEMS);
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
    if (last && kind === 'message' && last.kind === 'message') {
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
      source?: LocalTurnReceipt['source'];
      policyDenials?: number;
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
    if (outcome.phase === 'completed') this.confirmTurnPrompt(runId, turn);
    const required = rec.snapshot.requireTaskReport === true;
    const { receipt, taskReport }: { receipt: LocalTurnReceipt; taskReport?: LocalTaskReport } = outcome.phase === 'completed'
      ? assessLocalDelivery(runId, turn, required, outcome.response ?? '',
        rec.snapshot.evidence?.changedFilesTruncated ? undefined : rec.snapshot.evidence?.changedFiles)
      : { receipt: { source: outcome.source ?? (outcome.phase === 'killed' ? 'host_cancel' : 'host'), delivery: 'missing',
        acceptance: required ? 'incomplete' : 'not_requested', sideEffects: 'unknown' } };
    if (taskReport) rec.snapshot.taskReport = taskReport;
    if (outcome.policyDenials) receipt.policyDenials = outcome.policyDenials;
    rec.snapshot.receipt = receipt;
    rec.snapshot.phase = outcome.phase;
    rec.snapshot.finishedAt = now;
    rec.snapshot.updatedAt = now;
    rec.snapshot.durationMs = outcome.durationMs ?? Math.max(0, now - rec.snapshot.startedAt);
    rec.snapshot.canCancel = false;
    rec.cancelling = false;
    rec.cancel = undefined;
    if (outcome.phaseDetail !== undefined) {
      rec.snapshot.phaseDetail = truncateRunText(outcome.phaseDetail, MAX_EVENT_SUMMARY_CHARS);
    }
    if (outcome.threadId) rec.snapshot.threadId = outcome.threadId;
    if (outcome.usage) rec.snapshot.usage = outcome.usage;
    rec.snapshot.canResume = canResumeLocalAgentRun(rec.snapshot);

    // Always converge any lingering streaming/running transcript entries (even when response is present).
    settleTranscriptItems(rec.transcript, outcome.phase);

    if (outcome.response !== undefined) {
      rec.response = clipBounded(outcome.response, MAX_RESPONSE_CHARS);
      rec.snapshot.responsePreview = truncateRunText(rec.response, MAX_RESPONSE_PREVIEW_CHARS);
      let matchedFinal = false;
      for (let i = rec.transcript.length - 1; i >= 0; i--) {
        const entry = rec.transcript[i]!;
        if (entry.kind === 'user') break; // Only match against the current turn's messages.
        if (entry.kind === 'message' && entry.text.trim() === rec.response.trim()) {
          matchedFinal = true;
          break;
        }
      }
      if (!matchedFinal && rec.response.trim()) {
        const turnSuffix = (rec.snapshot.turns ?? 1) > 1 ? `-t${rec.snapshot.turns}` : '';
        this.upsertTranscript(runId, {
          id: `final-response${turnSuffix}`,
          kind: 'message',
          startedAt: now,
          updatedAt: now,
          text: rec.response,
          streaming: false,
        });
      }
    }

    if (outcome.error !== undefined) {
      rec.snapshot.error = truncateRunText(outcome.error, MAX_EVENT_DETAIL_CHARS);
      this.appendEvent(runId, 'error', outcome.error);
      this.upsertTranscript(runId, {
        id: `phase-outcome-${now}`,
        kind: 'status',
        at: now,
        title: outcome.phase === 'killed' ? 'Stopped' : 'Failed',
        detail: rec.snapshot.error,
        tone: outcome.phase === 'killed' ? 'warning' : 'error',
      });
    } else if (outcome.phase === 'completed') {
      this.appendEvent(runId, 'phase', outcome.phaseDetail ?? 'Completed');
    } else if (outcome.phase === 'killed') {
      this.appendEvent(runId, 'phase', outcome.phaseDetail ?? 'Stopped');
    }

    // The turn body can reach disk before the run manifest. Record admission in both
    // so a recovered completion keeps the policy decision made at settlement.
    if (this.onRunSettled && rec.snapshot.worktree?.status === 'active') {
      try {
        const review = this.onRunSettled(cloneSnapshot(rec, false));
        if (review) rec.snapshot.worktree.agentMerge = review;
      } catch { /* listener errors must not break finish */ }
    }
    const saved = rec.history.save({
      runId, turn, status: outcome.phase, receipt,
      ...(rec.snapshot.worktree?.agentMerge?.rootReview && { agentMerge: rec.snapshot.worktree.agentMerge }),
      ...(taskReport ? { taskReport } : {}),
      ...(rec.snapshot.turnCallId ? { callId: rec.snapshot.turnCallId } : {}),
      ...(rec.snapshot.evidence ? { evidence: deepCloneJson(rec.snapshot.evidence) } : {}),
      ...(rec.snapshot.routeSummary ? { routeSummary: rec.snapshot.routeSummary } : {}),
      ...(rec.snapshot.accountId ? { accountId: rec.snapshot.accountId } : {}),
      ...(outcome.response !== undefined ? { response: outcome.response } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    });
    this.prune(runId); // All other runs may still be live: do not expire the result we just returned.
    this.schedulePersist(runId, true);
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    return this.withIndexWarning(saved);
  }

  isLiveTurn(runId: string, turn: number): boolean {
    const run = this.records.get(runId)?.snapshot;
    return !!run && (run.turns ?? 1) === turn && isLocalAgentRunLive(run.phase);
  }

  turnResult(runId: string, turn: number): LocalAgentTurnResult | undefined {
    const result = this.records.get(runId)?.history.get(turn);
    return result && this.withIndexWarning(result);
  }

  admittedCall(sessionId: string, callId: string): { runId: string; turn: number } | undefined {
    for (const { snapshot, history } of this.records.values()) {
      if (snapshot.sessionId !== sessionId) continue;
      if (snapshot.callId === callId) return { runId: snapshot.runId, turn: 1 };
      if (snapshot.turnCallId === callId) return { runId: snapshot.runId, turn: snapshot.turns ?? 1 };
      const prior = history.index().find(ref => ref.callId === callId);
      if (prior) return { runId: snapshot.runId, turn: prior.turn };
    }
  }

  enqueuePrompt(
    runId: string,
    item: { prompt: string; model?: string; effort?: string; images?: LocalAgentImageAttachment[] },
  ): LocalAgentQueuedPrompt | undefined {
    const rec = this.records.get(runId);
    if (!rec) return undefined;
    const list = rec.snapshot.queuedPrompts ?? [];
    if (list.length >= MAX_QUEUED_PROMPTS_PER_RUN) return undefined;
    const entry: LocalAgentQueuedPrompt = {
      id: `q-${randomUUID().slice(0, 8)}`,
      prompt: clipBounded(item.prompt, MAX_PROMPT_CHARS),
      ...(item.images?.length ? { images: this.storeImages(runId, item.images) } : {}),
      createdAt: Date.now(),
      ...(item.model ? { model: item.model } : {}),
      ...(item.effort ? { effort: item.effort } : {}),
    };
    rec.snapshot.queuedPrompts = [...list, entry];
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId);
    return { ...entry };
  }

  removeQueuedPrompt(runId: string, itemId: string): boolean {
    const rec = this.records.get(runId);
    if (!rec || !rec.snapshot.queuedPrompts?.length) return false;
    const next = rec.snapshot.queuedPrompts.filter(item => item.id !== itemId);
    if (next.length === rec.snapshot.queuedPrompts.length) return false;
    if (next.length > 0) {
      rec.snapshot.queuedPrompts = next;
    } else {
      delete rec.snapshot.queuedPrompts;
      delete rec.snapshot.queuePaused;
    }
    rec.snapshot.updatedAt = Date.now();
    if (this.store) this.pendingImagePrunes.add(runId);
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId);
    return true;
  }

  clearQueuedPrompts(runId: string): void {
    const rec = this.records.get(runId);
    if (!rec) return;
    delete rec.snapshot.queuedPrompts;
    delete rec.snapshot.queuePaused;
    if (this.store) this.pendingImagePrunes.add(runId);
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId);
  }

  shiftQueuedPrompt(runId: string): LocalAgentQueuedPrompt | undefined {
    const rec = this.records.get(runId);
    if (!rec || !rec.snapshot.queuedPrompts?.length) return undefined;
    const [head, ...rest] = rec.snapshot.queuedPrompts;
    if (rest.length > 0) {
      rec.snapshot.queuedPrompts = rest;
    } else {
      delete rec.snapshot.queuedPrompts;
    }
    delete rec.snapshot.queuePaused;
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId);
    return head ? { ...head } : undefined;
  }

  setQueuePaused(runId: string, paused: boolean): void {
    const rec = this.records.get(runId);
    if (!rec) return;
    if (paused && rec.snapshot.queuedPrompts?.length) {
      rec.snapshot.queuePaused = true;
    } else {
      delete rec.snapshot.queuePaused;
    }
    rec.snapshot.updatedAt = Date.now();
    this.emitChange({
      type: 'upsert',
      runId,
      ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}),
    }, true);
    this.schedulePersist(runId);
  }

  private withIndexWarning(result: LocalAgentTurnResult): LocalAgentTurnResult {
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

  get(runId: string, includeDetail = true): LocalAgentRunSnapshot | undefined {
    const rec = this.records.get(runId);
    return rec ? cloneSnapshot(rec, includeDetail) : undefined;
  }

  delete(runId: string): boolean {
    const rec = this.records.get(runId);
    if (!rec || this.imagePins.has(runId)) return false;
    this.records.delete(runId);
    const timer = this.pendingNotifyTimers.get(runId);
    if (timer) clearTimeout(timer);
    this.pendingNotifyTimers.delete(runId);
    this.emitChange({ type: 'delete', runId, ...(rec.snapshot.sessionId ? { sessionId: rec.snapshot.sessionId } : {}) }, true);
    this.schedulePersist(runId, true);
    return true;
  }

  list(sessionId?: string): LocalAgentRunSnapshot[] {
    const items: LocalAgentRunSnapshot[] = [];
    for (const rec of this.records.values()) {
      if (sessionId && rec.snapshot.sessionId !== sessionId) continue;
      items.push(cloneSnapshot(rec, false));
    }
    items.sort((a, b) => {
      const aLive = isLocalAgentRunLive(a.phase);
      const bLive = isLocalAgentRunLive(b.phase);
      if (aLive !== bLive) return aLive ? -1 : 1;
      const diff = aLive
        ? b.startedAt - a.startedAt
        : (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
      return diff || a.runId.localeCompare(b.runId);
    });
    return items;
  }

  private prune(protectId?: string): void {
    if (this.records.size <= MAX_RETAINED_RUNS) return;
    const settled = [...this.records.values()]
      .filter(rec => rec.snapshot.runId !== protectId && !isLocalAgentRunLive(rec.snapshot.phase) && rec.snapshot.worktree?.agentMerge?.status !== 'processing' &&
        !(rec.snapshot.worktree?.agentMerge?.rootReview && rec.snapshot.worktree.status === 'active' && rec.snapshot.worktree.agentMerge.stage !== 'complete') && !this.imagePins.has(rec.snapshot.runId))
      .sort((a, b) => (a.snapshot.finishedAt ?? a.snapshot.updatedAt) - (b.snapshot.finishedAt ?? b.snapshot.updatedAt));
    while (this.records.size > MAX_RETAINED_RUNS && settled.length > 0) {
      const oldest = settled.shift()!;
      this.records.delete(oldest.snapshot.runId);
      if (this.store) this.dirty.add(oldest.snapshot.runId);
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

function cloneSnapshot(rec: MutableRunRecord, includeDetail: boolean): LocalAgentRunSnapshot {
  const { taskReport, ...snapshot } = rec.snapshot;
  return {
    ...snapshot,
    ...(includeDetail && taskReport ? { taskReport: structuredClone(taskReport) } : {}),
    ...(snapshot.receipt ? { receipt: structuredClone(snapshot.receipt) } : {}),
    ...(snapshot.evidence ? { evidence: deepCloneJson(snapshot.evidence) } : {}),
    ...(snapshot.review ? { review: deepCloneJson(snapshot.review) } : {}),
    ...(snapshot.usage ? { usage: deepCloneJson(snapshot.usage) } : {}),
    ...(snapshot.worktree ? { worktree: deepCloneJson(snapshot.worktree) } : {}),
    ...(snapshot.queuedPrompts?.length ? { queuedPrompts: snapshot.queuedPrompts.map(item => ({ ...item })) } : {}),
    canResume: canResumeLocalAgentRun(snapshot),
    events: snapshot.events.map(e => ({ ...e })),
    ...(includeDetail ? {
      ...(rec.latestDeliveredCorrection ? { latestDeliveredCorrection: rec.latestDeliveredCorrection } : {}),
      ...(rec.prompt !== undefined ? { prompt: rec.prompt } : {}),
      ...(rec.response !== undefined ? { response: rec.response } : {}),
      transcript: rec.transcript.map(item => ({ ...item })),
    } : {}),
  };
}

export function localAgentRunsRoute(tracker: LocalAgentRunTracker) {
  return {
    path: `/${LOCAL_AGENT_RUNS_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      const params = new URL(request.url).searchParams;
      const runId = params.get('runId')?.trim();
      if (runId) {
        const run = tracker.get(runId, true);
        if (!run) {
          return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
        }
        return Response.json({ run }, { headers: noStore });
      }
      const sessionId = params.get('sessionId')?.trim() || undefined;
      return Response.json({ runs: tracker.list(sessionId) }, { headers: noStore });
    },
  };
}

export function localAgentStreamRoute(tracker: LocalAgentRunTracker) {
  return {
    path: `/${LOCAL_AGENT_STREAM_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      const params = new URL(request.url).searchParams;
      const runId = params.get('runId')?.trim() || undefined;
      const sessionId = params.get('sessionId')?.trim() || undefined;

      if (runId && !tracker.get(runId, false)) {
        return Response.json({ error: 'not_found' }, { status: 404, headers: noStore });
      }

      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let closed = false;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (unsubscribe) {
              unsubscribe();
              unsubscribe = undefined;
            }
            if (heartbeat) {
              clearInterval(heartbeat);
              heartbeat = undefined;
            }
            request.signal.removeEventListener('abort', onAbort);
          };

          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
              controller.enqueue(encoder.encode(payload));
            } catch {
              cleanup();
            }
          };

          const onAbort = () => {
            cleanup();
            try { controller.close(); } catch { /* already closed */ }
          };

          request.signal.addEventListener('abort', onAbort, { once: true });

          // Initial full snapshot immediately on connect.
          if (runId) {
            const run = tracker.get(runId, true);
            if (!run) {
              send('not_found', { runId });
              onAbort();
              return;
            }
            send('snapshot', { run });
          } else {
            send('snapshot', { runs: tracker.list(sessionId) });
          }

          unsubscribe = tracker.subscribe((change) => {
            if (closed) return;
            if (runId) {
              if (change.runId !== runId) return;
              if (change.type === 'delete') {
                send('not_found', { runId });
                return;
              }
              const run = tracker.get(runId, true);
              if (run) send('update', { run });
              return;
            }
            if (sessionId && change.sessionId && change.sessionId !== sessionId) return;
            send('snapshot', { runs: tracker.list(sessionId) });
          });

          heartbeat = setInterval(() => {
            if (closed) return;
            try {
              controller.enqueue(encoder.encode(': ping\n\n'));
            } catch {
              cleanup();
            }
          }, SSE_HEARTBEAT_MS);
          heartbeat.unref();
        },
        cancel() {
          closed = true;
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = undefined;
          }
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          'x-accel-buffering': 'no',
        },
      });
    },
  };
}

export function localAgentCancelRoute(tracker: LocalAgentRunTracker) {
  return {
    path: `/${LOCAL_AGENT_CANCEL_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as { runId?: unknown; reason?: unknown; turn?: unknown };
        const runId = typeof body?.runId === 'string' ? body.runId.trim() : '';
        if (!runId) {
          return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        }
        const turn = body.turn;
        if (turn !== undefined && (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1)) {
          return Response.json({ ok: false, error: 'invalid_turn' }, { status: 400, headers: noStore });
        }
        const reason = typeof body?.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 120)
          : 'Stopped by user';
        const outcome = tracker.cancel(runId, reason, turn);
        return Response.json(
          { ok: outcome === 'requested' || outcome === 'already-finished', status: outcome },
          { status: outcome === 'turn-mismatch' ? 409 : outcome === 'not-found' ? 404 : 200, headers: noStore },
        );
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
    },
  };
}

const MAX_IMAGE_REQUEST_BYTES = 72 * 1024 * 1024;
async function readImageRequest(request: Request, limit = MAX_IMAGE_REQUEST_BYTES): Promise<Record<string, unknown>> {
  if (Number(request.headers.get('content-length')) > limit) throw new Error('request_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('invalid_json');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error('request_too_large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>; }
  catch { throw new Error('invalid_json'); }
}
function imageRequestError(error: unknown): Response {
  const raw = error instanceof Error ? error.message : '';
  const message = /^(request_too_large|invalid_image_count|invalid_image|invalid_image_type|invalid_image_data|image_too_large|invalid_json)$/.test(raw) ? raw : 'invalid_json';
  return Response.json({ ok: false, error: message }, { status: message === 'request_too_large' ? 413 : 400, headers: noStore });
}

const workspaceRequirementSchema = z.object({
  requiresShell: z.boolean().optional(),
  requiresDirectoryListing: z.boolean().optional(),
  requiresWorkspaceSearch: z.boolean().optional(),
});

export function localAgentResumeRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_RESUME_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'streaming' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.resume) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await readImageRequest(request);
        const runId = typeof body?.runId === 'string' ? body.runId.trim() : '';
        const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        const images = body.images === undefined ? [] : validateLocalAgentImages(body.images);
        if (!prompt && !images.length) return Response.json({ ok: false, error: 'empty_prompt' }, { status: 400, headers: noStore });
        const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const effort = typeof body?.effort === 'string' && body.effort.trim() ? body.effort.trim() : undefined;
        const approvalPolicy = body.approval_policy;
        if (approvalPolicy !== undefined && !isDelegatedApprovalPolicy(approvalPolicy))
          return Response.json({ ok: false, error: 'invalid_approval_policy' }, { status: 400 });
        const accountId = body.accountId;
        if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim()))
          return Response.json({ ok: false, error: 'invalid_account_id' }, { status: 400 });
        if (body.requireTaskReport !== undefined && typeof body.requireTaskReport !== 'boolean')
          return Response.json({ ok: false, error: 'invalid_report_requirement' }, { status: 400, headers: noStore });
        if (Object.hasOwn(body, 'constraints')) return Response.json({ ok: false, error: 'Pass workspace requirements as top-level fields.' }, { status: 400, headers: noStore });
        const requirements = workspaceRequirementSchema.safeParse(body);
        if (!requirements.success) return Response.json({ ok: false, error: 'invalid_workspace_requirements' }, { status: 400, headers: noStore });
        const hasRequirements = Object.keys(requirements.data).length > 0;
        const options = (model || effort || approvalPolicy || accountId || images.length || hasRequirements || body.requireTaskReport) ? {
          ...(body.requireTaskReport ? { requireTaskReport: true } : {}),
          ...(hasRequirements ? { constraints: requirements.data } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(images.length ? { images } : {}),
          ...(approvalPolicy ? { approvalPolicy } : {}), ...(accountId ? { accountId } : {}) } : undefined;
        const result = await actions.resume(runId, prompt, options).catch(() => ({ ok: false as const, status: 500, error: 'internal_error' }));
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch (error) {
        return imageRequestError(error);
      }
    },
  };
}

export function localAgentQueueRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_QUEUE_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'streaming' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.queue) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await readImageRequest(request) as {
          runId?: unknown;
          action?: unknown;
          itemId?: unknown;
          prompt?: unknown;
          model?: unknown;
          effort?: unknown;
          images?: unknown;
        };
        const runId = typeof body?.runId === 'string' ? body.runId.trim() : '';
        const action = body?.action;
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        if (action !== 'enqueue' && action !== 'remove' && action !== 'clear' && action !== 'resume-queue' && action !== 'steer') {
          return Response.json({ ok: false, error: 'invalid_action' }, { status: 400, headers: noStore });
        }
        const prompt = typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : undefined;
        const images = body.images === undefined ? [] : validateLocalAgentImages(body.images);
        if ((action === 'enqueue' || action === 'steer') && !prompt && !images.length && !(action === 'steer' && body.itemId)) return Response.json({ ok: false, error: 'empty_prompt' }, { status: 400, headers: noStore });
        const itemId = typeof body?.itemId === 'string' && body.itemId.trim() ? body.itemId.trim() : undefined;
        const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const effort = typeof body?.effort === 'string' && body.effort.trim() ? body.effort.trim() : undefined;
        const result = await actions.queue(runId, {
          action,
          ...(itemId ? { itemId } : {}),
          ...(prompt ? { prompt } : {}),
          ...(images.length ? { images } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        }).catch(() => ({ ok: false as const, status: 500, error: 'internal_error' }));
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch (error) {
        return imageRequestError(error);
      }
    },
  };
}

export function localAgentImageRoute(tracker: LocalAgentRunTracker) {
  return { path: `/${LOCAL_AGENT_IMAGE_PATH}`, methods: ['GET'] as const, requestBody: 'buffered' as const, auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      try {
        const image = tracker.readImage(url.searchParams.get('runId') ?? '', url.searchParams.get('imageId') ?? '');
        if (!image) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(image.data), { headers: { 'Content-Type': image.mimeType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' } });
      } catch { return new Response(null, { status: 400 }); }
    },
  };
}

export function localAgentHandoffRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_HANDOFF_PATH}`, auth: 'required' as const,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.handoff) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as {
          runId?: unknown;
          targetAgent?: unknown;
          accountId?: unknown;
          model?: unknown;
          effort?: unknown;
          prompt?: unknown;
          shareWorktree?: unknown;
          requireTaskReport?: unknown;
          approvalPolicy?: unknown;
        };
        const runId = typeof body?.runId === 'string' ? body.runId.trim() : '';
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        if (!isLocalAgentId(body?.targetAgent)) {
          return Response.json({ ok: false, error: 'invalid_target_agent' }, { status: 400, headers: noStore });
        }
        const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const effort = typeof body?.effort === 'string' && body.effort.trim() ? body.effort.trim() : undefined;
        const prompt = typeof body?.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : undefined;
        const shareWorktree = body?.shareWorktree === true;
        if (body.requireTaskReport !== undefined && typeof body.requireTaskReport !== 'boolean')
          return Response.json({ ok: false, error: 'invalid_report_requirement' }, { status: 400 });
        if (body.approvalPolicy !== undefined && !isDelegatedApprovalPolicy(body.approvalPolicy))
          return Response.json({ ok: false, error: 'invalid_approval_policy' }, { status: 400, headers: noStore });
        if (body.accountId !== undefined && (typeof body.accountId !== 'string' || !body.accountId.trim()))
          return Response.json({ ok: false, error: 'invalid_account_id' }, { status: 400, headers: noStore });
        const result = await actions.handoff(runId, {
          targetAgent: body.targetAgent,
          ...(body.accountId ? { accountId: body.accountId } : {}),
          ...(body.requireTaskReport ? { requireTaskReport: true } : {}),
          ...(body.approvalPolicy ? { approvalPolicy: body.approvalPolicy } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(prompt ? { prompt } : {}),
          shareWorktree,
        });
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
    },
  };
}

export function localAgentDiffRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_DIFF_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      const query = new URL(request.url).searchParams;
      const runId = query.get('runId')?.trim() ?? '';
      if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
      const file = query.get('file');
      const result = file !== null
        ? await actions.fileDiff?.(runId, file, { force: ['1', 'true'].includes(query.get('force') ?? '') })
        : await actions.diff?.(runId, { mode: query.get('mode') === 'summary' ? 'summary' : 'full' });
      if (!result) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      if (!result.ok) {
        return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
      }
      return Response.json(result.diff, { headers: noStore });
    },
  };
}

export function localAgentMergeReviewRoute(action: 'preflight' | 'prepareConflict', actions: LocalAgentRouteActions) {
  const read = action === 'preflight';
  const method = read ? 'GET' : 'POST';
  return {
    path: '/' + (read ? LOCAL_AGENT_PREFLIGHT_PATH : LOCAL_AGENT_PREPARE_CONFLICT_PATH),
    methods: [method] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request) {
      const query = new URL(request.url).searchParams;
      const body = read ? null : await request.json().catch(() => null);
      const id = read ? query.get('runId') : body?.runId;
      if (request.signal.aborted || request.method !== method || typeof id !== 'string' || !id.trim())
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      try {
        const result = read ? await actions.preflight?.(id.trim(), { strategy: query.get('strategy') === 'squash' ? 'squash' : 'merge' })
          : await actions.prepareConflict?.(id.trim());
        if (!result) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
        return Response.json(result, { status: result.ok ? 200 : result.status, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

export function localAgentSmartMergeDecisionRoute(actions: LocalAgentRouteActions) {
  const id = z.string().min(1).max(256).refine(s => s === s.trim());
  const schema = z.strictObject({ sessionId: id, runId: id, batchId: id, decisionToken: id,
    turn: z.number().int().positive(), action: z.enum(['resolve', 'acknowledge', 'skip', 'revert', 'restore_backups']) });
  return {
    path: '/' + LOCAL_AGENT_SMART_MERGE_PATH + '/decision',
    methods: ['POST'] as const, requestBody: 'buffered' as const, auth: 'required' as const,
    async fetch(request: Request) {
      const body = schema.safeParse(await request.json().catch(() => null));
      if (request.method !== 'POST' || request.signal.aborted || !body.success || !actions.smartMergeDecision)
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      try {
        const result = await actions.smartMergeDecision(body.data);
        return Response.json(result, { status: result.ok ? 200 : 409, headers: noStore });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return Response.json({ ok: false, error }, { status: error === 'decision_stale' ? 409 : 503, headers: noStore });
      }
    },
  };
}

export function localAgentSmartMergeRoute(actions: LocalAgentRouteActions) {
  return {
    path: '/' + LOCAL_AGENT_SMART_MERGE_PATH,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request) {
      const body = await request.json().catch(() => null);
      if (request.method !== 'POST' || request.signal.aborted || typeof body?.sessionId !== 'string' ||
          !body.sessionId.trim() || body.sessionId !== body.sessionId.trim() || Object.keys(body).length !== 1 || !actions.smartMerge)
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      try {
        return Response.json(await actions.smartMerge(body.sessionId), { headers: noStore });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 503, headers: noStore });
      }
    },
  };
}

export function localAgentMergeRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_MERGE_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.merge) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as { runId?: unknown; strategy?: unknown; commitMessage?: unknown };
        const runId = typeof body?.runId === 'string' ? body.runId.trim() : '';
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        const strategy = body?.strategy === 'squash' ? 'squash' : body?.strategy === 'merge' ? 'merge' : undefined;
        const commitMessage = typeof body?.commitMessage === 'string' ? body.commitMessage : undefined;
        const options: WorktreeMergeOptions | undefined = (strategy || commitMessage !== undefined)
          ? { ...(strategy ? { strategy } : {}), ...(commitMessage !== undefined ? { commitMessage } : {}) }
          : undefined;
        const result = await actions.merge(runId, options);
        if (!result.ok) {
          return Response.json(
            result,
            { status: result.status, headers: noStore },
          );
        }
        return Response.json(result, { headers: noStore });
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
    },
  };
}

export function localAgentDeleteRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_DELETE_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const body = await request.json().catch(() => null) as { runId?: unknown; discardWorktree?: unknown; onlySettled?: unknown } | null;
      if (request.signal.aborted || request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body))
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
      if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
      if (body.discardWorktree !== undefined && typeof body.discardWorktree !== 'boolean')
        return Response.json({ ok: false, error: 'invalid_discard_worktree' }, { status: 400, headers: noStore });
      if (body.onlySettled !== undefined && typeof body.onlySettled !== 'boolean')
        return Response.json({ ok: false, error: 'invalid_only_settled' }, { status: 400, headers: noStore });
      if (!actions.delete) return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      try {
        const result = await actions.delete(runId, { ...(typeof body.discardWorktree === 'boolean' ? { discardWorktree: body.discardWorktree } : {}), ...(typeof body.onlySettled === 'boolean' ? { onlySettled: body.onlySettled } : {}) });
        return Response.json(result, { status: result.ok ? 200 : result.status, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

export function localAgentDiscardRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_DISCARD_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.discard) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const body = await request.json() as { runId?: unknown };
        const runId = typeof body?.runId === 'string' ? body.runId.trim() : '';
        if (!runId) return Response.json({ ok: false, error: 'missing_run_id' }, { status: 400, headers: noStore });
        const result = await actions.discard(runId);
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result, { headers: noStore });
      } catch {
        return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
      }
    },
  };
}

const MAX_SELECTED_WORKTREE_CLEANUP_IDS = 500;

export function localAgentWorktreesRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_WORKTREES_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET' || !actions.worktrees) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      try {
        const result = await actions.worktrees();
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status, headers: noStore });
        }
        return Response.json(result.snapshot, { headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

export function localAgentWorktreesReconcileRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_WORKTREES_RECONCILE_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'POST' || !actions.reconcileWorktrees) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      let rawText: string;
      try {
        rawText = await request.text();
      } catch {
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      let body: Record<string, unknown> = {};
      if (rawText.trim()) {
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: noStore });
        }
      }
      let runId: string | undefined;
      if (body.runId !== undefined) {
        if (typeof body.runId !== 'string' || !body.runId.trim()) {
          return Response.json({ ok: false, error: 'invalid_run_id' }, { status: 400, headers: noStore });
        }
        runId = body.runId.trim();
      }
      if (body.autoClean !== undefined && typeof body.autoClean !== 'boolean') {
        return Response.json({ ok: false, error: 'invalid_auto_clean' }, { status: 400, headers: noStore });
      }
      try {
        const result = await actions.reconcileWorktrees({
          ...(runId ? { runId } : {}),
          ...(typeof body.autoClean === 'boolean' ? { autoClean: body.autoClean } : {}),
        });
        return Response.json(result, { status: result.ok ? 200 : result.status, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

export function localAgentWorktreesCleanupRoute(actions: LocalAgentRouteActions) {
  return {
    path: `/${LOCAL_AGENT_WORKTREES_CLEANUP_PATH}`,
    methods: ['POST'] as const,
    requestBody: 'buffered' as const,
    auth: 'required' as const,
    async fetch(request: Request): Promise<Response> {
      const body = await request.json().catch(() => null) as { mode?: unknown; ids?: unknown } | null;
      if (request.signal.aborted || request.method !== 'POST' || !body || typeof body !== 'object' || Array.isArray(body)) {
        return Response.json({ ok: false, error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      if (!actions.cleanupWorktrees) {
        return Response.json({ ok: false, error: 'unavailable' }, { status: 400, headers: noStore });
      }
      let options: { mode: 'safe' } | { mode: 'selected'; ids: string[] };
      if (body.mode === 'safe') {
        if (body.ids !== undefined) {
          return Response.json({ ok: false, error: 'ids_not_allowed_for_safe_mode' }, { status: 400, headers: noStore });
        }
        options = { mode: 'safe' };
      } else if (body.mode === 'selected') {
        if (!Array.isArray(body.ids) || body.ids.length > MAX_SELECTED_WORKTREE_CLEANUP_IDS) {
          return Response.json({ ok: false, error: 'invalid_ids' }, { status: 400, headers: noStore });
        }
        const ids: string[] = [];
        for (const entry of body.ids) {
          if (typeof entry !== 'string' || !entry.trim()) {
            return Response.json({ ok: false, error: 'invalid_ids' }, { status: 400, headers: noStore });
          }
          ids.push(entry.trim());
        }
        options = { mode: 'selected', ids };
      } else {
        return Response.json({ ok: false, error: 'invalid_mode' }, { status: 400, headers: noStore });
      }
      try {
        const result = await actions.cleanupWorktrees(options);
        if (!result.ok) {
          return Response.json({ ok: false, error: result.error }, { status: result.status ?? 400, headers: noStore });
        }
        const { status: _status, ...payload } = result;
        return Response.json(payload, { headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

const optionalText = z.string().trim().min(1).optional();
const previewSchema = z.strictObject({
  ...workspaceRequirementSchema.shape,
  category: optionalText, agent: optionalText, accountId: optionalText, model: optionalText, effort: optionalText,
  approvalPolicy: z.enum(['auto', 'review', 'file-only']).optional(),
  writeMode: z.enum(['read-only', 'workspace-write', 'worktree']).optional(), worktree: z.boolean().optional(),
  requiresWorktree: z.boolean().optional(), difficulty: z.enum(['light', 'standard', 'heavy']).optional(),
  workload: z.enum(workloads).optional(), focus: z.enum(focuses).optional(), depth: z.enum(['routine', 'complex']).optional(),
  refresh: z.boolean().optional(), requiresStrictReadOnly: z.boolean().optional(), requiresResume: z.boolean().optional(),
  requiresImage: z.boolean().optional(), requiresMcpBridge: z.boolean().optional(),
});
const startSchema = previewSchema.extend({ requireTaskReport: z.boolean().optional(), prompt: z.string().trim().max(200000), description: optionalText,
  sessionId: optionalText, sourceRunId: optionalText, cwd: optionalText, images: z.unknown().optional() });

export function workbenchRoute(kind: 'start' | 'preview', actions: LocalAgentRouteActions) {
  return {
    path: '/' + (kind === 'start' ? LOCAL_AGENT_START_PATH : LOCAL_AGENT_PREVIEW_PATH),
    methods: ['POST'] as const, requestBody: 'streaming' as const, auth: 'required' as const,
    async fetch(request: Request) {
      let input: unknown;
      try { input = await readImageRequest(request, kind === 'start' ? MAX_IMAGE_REQUEST_BYTES : 256 * 1024); }
      catch (error) { return imageRequestError(error instanceof SyntaxError ? new Error('invalid_json') : error); }
      const valid = (kind === 'start' ? startSchema : previewSchema).safeParse(input);
      if (request.signal.aborted || request.method !== 'POST' || !valid.success)
        return Response.json({ ok: false, error: valid.error?.issues[0]?.message ?? 'Invalid request' }, { status: 400, headers: noStore });
      const data = valid.data as LocalAgentStartRequest;
      try {
        if (kind === 'start') {
          const images = data.images === undefined ? [] : validateLocalAgentImages(data.images);
          if (images.length) data.images = images;
          else delete data.images;
          if (!data.prompt && !images.length) return Response.json({ ok: false, error: 'empty_prompt' }, { status: 400, headers: noStore });
        }
      } catch (error) { return imageRequestError(error); }
      try {
        const result = kind === 'start' ? await actions.start!(data)
          : await actions.preview!(valid.data as LocalAgentPreviewRequest);
        return Response.json(result, { status: 'status' in result ? result.status : 200, headers: noStore });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500, headers: noStore });
      }
    },
  };
}

export function installLocalAgentRunRoutes(
  ctx: Context,
  tracker: LocalAgentRunTracker,
  actions: LocalAgentRouteActions = {},
): void {
  ctx.inject(['connection'], (child) => {
    const registry = localAgentFetchRegistry(child);
    if (!registry) return;
    const routes = [
      localAgentRunsRoute(tracker), localAgentStreamRoute(tracker), localAgentCancelRoute(tracker), localAgentImageRoute(tracker),
      ...(actions.start ? [workbenchRoute('start', actions)] : []),
      ...(actions.preview ? [workbenchRoute('preview', actions)] : []),
      ...(actions.resume ? [localAgentResumeRoute(actions)] : []),
      ...(actions.queue ? [localAgentQueueRoute(actions)] : []),
      ...(actions.handoff ? [localAgentHandoffRoute(actions)] : []),
      ...(actions.diff || actions.fileDiff ? [localAgentDiffRoute(actions)] : []),
      ...(actions.preflight ? [localAgentMergeReviewRoute('preflight', actions)] : []),
      ...(actions.prepareConflict ? [localAgentMergeReviewRoute('prepareConflict', actions)] : []),
      ...(actions.smartMergeDecision ? [localAgentSmartMergeDecisionRoute(actions)] : []),
      ...(actions.smartMerge ? [localAgentSmartMergeRoute(actions)] : []),
      ...(actions.merge ? [localAgentMergeRoute(actions)] : []),
      ...(actions.discard ? [localAgentDiscardRoute(actions)] : []),
      ...(actions.delete ? [localAgentDeleteRoute(actions)] : []),
      ...(actions.worktrees ? [localAgentWorktreesRoute(actions)] : []),
      ...(actions.reconcileWorktrees ? [localAgentWorktreesReconcileRoute(actions)] : []),
      ...(actions.cleanupWorktrees ? [localAgentWorktreesCleanupRoute(actions)] : []),
    ];
    const disposers = routes.map(route => registry.register(route));
    child.effect(() => () => {
      tracker.flushToDisk();
      for (const dispose of disposers) {
        if (typeof dispose === 'function') void dispose();
      }
    }, 'octopus.localAgentRunRoutes');
  });
}
