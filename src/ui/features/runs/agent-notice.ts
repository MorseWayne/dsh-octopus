import { preview } from './task-evidence.ts';

export const NOTICE = 'octopus-local-notice';
type RecordData = Record<string, unknown>;
function record(value: unknown): value is RecordData {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const limit = 64 * 1024;
export function parseNotice(event: unknown) {
  if (!record(event) || !Number.isSafeInteger(event.seq) || event.type !== 'user/message' || event.surfaceOp !== 'append' || !record(event.data)) return null;
  const { source, id, role, content } = event.data;
  if (role !== 'user' || typeof id !== 'string' || !id.trim() || !record(source) ||
      source.kind !== 'octopus-local-result' || source.form !== 'notice' || source.version !== undefined ||
      typeof source.runId !== 'string' || !/^lar-[a-f0-9]{12}$/.test(source.runId) ||
      typeof source.turn !== 'number' || !Number.isSafeInteger(source.turn) || source.turn < 1 ||
      !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') return null;
  const text = content[0].text;
  if (typeof text !== 'string' || text.length > limit || new TextEncoder().encode(text).length > limit) return null;
  let body: unknown;
  try { body = JSON.parse(text); } catch { return null; }
  if (!record(body) || body.runId !== source.runId || body.turn !== source.turn || body.version !== undefined) return null;
  const base = { id, runId: source.runId, turn: source.turn, seq: event.seq,
    time: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : undefined };
  const { status, type } = body;
  if (type === 'stall') {
    if (status !== 'running' || (body.kind !== 'tool-quiet' && body.kind !== 'waiting') ||
        typeof body.silentSeconds !== 'number' || !Number.isSafeInteger(body.silentSeconds) || body.silentSeconds < 1) return null;
    return { ...base, type, seconds: body.silentSeconds, tool: preview(body.tool, 60) } as const;
  }
  if (type === 'question') {
    if (status !== 'completed' || !record(body.pendingQuestion)) return null;
    const question = preview(body.pendingQuestion.question, 2000);
    return question ? { ...base, type, text: question } as const : null;
  }
  if (type !== 'result' || (status !== 'completed' && status !== 'failed' && status !== 'killed') ||
      body.pendingQuestion || body.needsCoordinatorReply) return null;
  const report = body.taskReport;
  if (report !== undefined && (!record(report) || report.runId !== source.runId || report.turn !== source.turn)) return null;
  if (typeof body.body !== 'string' && typeof body.preview !== 'string' && !report) return null;
  if (body.receipt !== undefined && !record(body.receipt)) return null;
  const receipt = record(body.receipt) ? body.receipt : undefined;
  const incomplete = receipt?.acceptance === 'incomplete' || receipt?.delivery === 'missing' ||
    receipt?.delivery === 'invalid_report' || !!receipt?.policyDenials;
  const summary = record(report) ? preview(report.summary) : '';
  return { ...base, type, status, incomplete, review: receipt?.acceptance === 'pending_review',
    text: summary || preview(body.body ?? body.preview, 1200) } as const;
}

export type Notice = NonNullable<ReturnType<typeof parseNotice>>;
interface ViewContext {
  state?: Notice;
  key: string;
  id: string;
  start?: { location: unknown };
}

// The host owns scheduling, ordering and replay. A single message is a single node.
export const noticeDefinition = {
  kind: NOTICE, target: 'chat',
  match: { 'user/message': (event: unknown) => {
    const notice = parseNotice(event);
    return notice ? { id: notice.id, role: 'start', exclusive: true } : null;
  } },
  start: (_: unknown, match: { event: unknown }) => parseNotice(match.event),
  update: (ctx: ViewContext) => ctx.state,
  buildViewNode: (ctx: ViewContext) => !ctx.state ? null : ({
    id: ctx.id, key: ctx.key, kind: NOTICE, target: 'chat', anchorSeq: ctx.state.seq,
    location: ctx.start?.location ?? { kind: 'unresolved' }, groupTree: 'input', visibility: 'visible', data: ctx.state,
  }),
};
