import { LOCAL_AGENT_STREAM_PATH, type LocalAgentDetailPatch, type LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
import { applyLocalAgentDetailPatch, type DetailCursor } from './features/runs/detail-patch.ts';
import { readSse, reduceRunList } from './run-stream.ts';
import type { StreamMessage, StreamTopic } from './shared-stream.ts';

// Reserve room for documents and RPCs on HTTP/1.1. Two different detail
// streams can run beside the list and AGY. Additional views use snapshots.
const MAX_DETAILS = 2;
const feeds = new Map<string, Feed>();
const base = new URL('../../', self.location.href);

function send(port: MessagePort, message: StreamMessage) {
  port.postMessage(message);
}

class Feed {
  private readonly ports = new Map<MessagePort, () => void>();
  private readonly controller = new AbortController();
  private latest?: StreamMessage;
  private cursor?: DetailCursor;
  private runs: readonly LocalAgentRunSnapshot[] = [];

  readonly key: string;
  readonly topic: StreamTopic;

  constructor(key: string, topic: StreamTopic) {
    this.key = key;
    this.topic = topic;
  }

  join(port: MessagePort, leave: () => void) {
    this.ports.set(port, leave);
    if (this.latest) send(port, this.latest);
    if (this.ports.size === 1) void this.start();
  }

  leave(port: MessagePort) {
    this.ports.delete(port);
    if (!this.ports.size && feeds.get(this.key) === this) {
      feeds.delete(this.key);
      this.controller.abort();
    }
  }

  private forward(event: string, data: unknown) {
    if (this.topic.kind === 'list') {
      const runs = reduceRunList(this.runs, event, data);
      if (!runs) return;
      this.runs = runs;
      this.latest = { type: 'event', event: 'snapshot', data: { runs } };
    } else if (this.topic.kind === 'agy') {
      if (event !== 'status') return;
      this.latest = { type: 'event', event, data };
    } else if (event === 'snapshot' || event === 'update') {
      const snapshot = data as Partial<DetailCursor>;
      if (snapshot.run?.runId !== this.topic.runId || (snapshot.seq ?? 0) !== 0) throw new Error('invalid_detail_snapshot');
      this.cursor = { run: snapshot.run, seq: 0 };
      this.latest = { type: 'event', event: 'resume', data: this.cursor };
    } else if (event === 'patch') {
      const cursor = this.cursor && applyLocalAgentDetailPatch(this.cursor, data as LocalAgentDetailPatch);
      if (!cursor) throw new Error('detail_cursor_mismatch');
      this.cursor = cursor;
      this.latest = { type: 'event', event: 'resume', data: cursor };
    } else if (event !== 'not_found') return;
    for (const port of this.ports.keys()) send(port, { type: 'event', event, data });
  }

  private async start() {
    const { topic, controller: { signal } } = this;
    const url = new URL(topic.kind === 'agy' ? 'plugins/agy-acp/events' : LOCAL_AGENT_STREAM_PATH, base);
    if (topic.kind === 'detail') url.searchParams.set('runId', topic.runId);
    if (topic.kind === 'list') url.searchParams.set('omitEvents', '1');
    if (topic.kind !== 'agy') url.searchParams.set('delta', topic.kind === 'detail' ? '2' : '1');
    // Both endpoints send comments at least every 25 seconds. A sleeping
    // laptop or a lost Wi-Fi link can leave fetch pending without an error.
    let activity = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - activity > 60_000) this.controller.abort();
    }, 10_000);
    const result = await readSse(() => fetch(url, {
      credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', signal,
      headers: { accept: 'text/event-stream' },
    }), signal, {
      onActivity: () => { activity = Date.now(); },
      onEvent: (event, data) => this.forward(event, data),
    });
    clearInterval(watchdog);
    if (feeds.get(this.key) !== this) return;
    feeds.delete(this.key);
    // Each page already handles reconnect and snapshot recovery. The first
    // returning subscriber opens the replacement, the rest join that feed.
    for (const [port, leave] of this.ports) {
      send(port, { type: 'end', result: signal.aborted ? 'error' : result });
      leave();
    }
  }
}

function connect(port: MessagePort) {
  let feed: Feed | undefined;
  let seen = Date.now();
  // Some browsers don't notify the worker when a renderer disappears.
  const timer = setInterval(() => {
    if (Date.now() - seen > 35_000) leave();
  }, 10_000);
  function leave() {
    clearInterval(timer);
    feed?.leave(port);
    feed = undefined;
    port.onmessage = null;
    port.removeEventListener('close', leave);
    port.close();
  }
  port.addEventListener('close', leave);
  port.onmessage = ({ data }: MessageEvent<StreamTopic | 'leave' | 'ping'>) => {
    seen = Date.now();
    if (data === 'leave') return leave();
    if (data === 'ping') return send(port, { type: 'alive' });
    if (feed || !data || !['list', 'agy', 'detail'].includes(data.kind)) return;
    if (data.kind === 'detail' && typeof data.runId !== 'string') return;
    const key = data.kind === 'detail' ? 'detail:' + data.runId : data.kind;
    feed = feeds.get(key);
    if (!feed) {
      if (data.kind === 'detail' && [...feeds.values()].filter(f => f.topic.kind === 'detail').length >= MAX_DETAILS) {
        send(port, { type: 'end', result: 'poll' });
        return leave();
      }
      feed = new Feed(key, data);
      feeds.set(key, feed);
    }
    send(port, { type: 'alive' });
    feed.join(port, leave);
  };
}

self.addEventListener('connect', event => connect((event as MessageEvent).ports[0]!));
