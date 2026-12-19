import type { SseCallbacks } from './run-stream.ts';

export type StreamTopic = { kind: 'list' } | { kind: 'agy' } | { kind: 'detail'; runId: string };
export type StreamResult = 'ended' | 'error' | 'not_found' | 'poll';
export type StreamMessage =
  | { type: 'event'; event: string; data: unknown }
  | { type: 'end'; result: StreamResult }
  | { type: 'alive' };

type WebBoot = { entries?: { id: string; rev: string }[] };

// DSH serves sibling client chunks at the revision of the owning package.
// A document-relative URL also keeps separate mounts and revisions isolated.
function workerUrl(): URL | undefined {
  if (typeof window === 'undefined') return;
  const boot = (window as Window & { __DSH_BOOT__?: WebBoot }).__DSH_BOOT__;
  const entry = boot?.entries?.find(row => row.id === 'dsh-octopus');
  if (!entry?.rev) return;
  const url = new URL('plugins/dsh-octopus/client.streams.js', document.baseURI);
  url.searchParams.set('rev', entry.rev);
  if (url.origin === window.location.origin) return url;
}

// One port per subscription, all connected to the same worker. Non-web hosts
// retain their local transport. Web clients without a worker use short reads.
export function consumeSharedStream(
  topic: StreamTopic, signal: AbortSignal, callbacks: SseCallbacks,
): Promise<StreamResult> | undefined {
  const url = workerUrl();
  if (!url) return;
  if (signal.aborted) return Promise.resolve('ended');
  if (typeof SharedWorker === 'undefined') return Promise.resolve('poll');

  return new Promise(resolve => {
    let worker: SharedWorker;
    try { worker = new SharedWorker(url); }
    catch { resolve('poll'); return; }
    const port = worker.port;
    let closed = false;
    let lastSeen = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - lastSeen > 25_000) finish('error');
      else port.postMessage('ping');
    }, 8_000);
    const abort = () => finish('ended');
    function finish(result: StreamResult) {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      signal.removeEventListener('abort', abort);
      worker.onerror = null;
      port.onmessage = null;
      port.postMessage('leave');
      port.close();
      if (result === 'not_found') callbacks.onNotFound?.();
      resolve(result);
    }
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = () => finish('poll');
    port.onmessageerror = () => finish('error');
    port.onmessage = ({ data }: MessageEvent<StreamMessage>) => {
      if (closed) return;
      lastSeen = Date.now();
      if (data.type === 'end') finish(data.result);
      if (data.type === 'event') {
        try { callbacks.onEvent(data.event, data.data); }
        catch { finish('error'); }
      }
    };
    port.postMessage(topic);
  });
}
