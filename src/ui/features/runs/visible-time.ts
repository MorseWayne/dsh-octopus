import * as React from 'react';

// Elapsed labels share one clock per cadence. Hidden pages catch up on show.
function clock(interval: number) {
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  const tick = () => {
    now = Date.now();
    for (const listener of listeners) listener();
  };
  const reset = () => {
    clearInterval(timer);
    if (!listeners.size || (typeof document !== 'undefined' && document.hidden)) return;
    timer = setInterval(tick, interval);
    tick();
  };
  return {
    read: () => now,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', reset);
        reset();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        clearInterval(timer);
        if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', reset);
      };
    },
  };
}

const seconds = clock(1000);
const minutes = clock(60_000);
const idle = () => () => {};

export function useVisibleTime(active: boolean, cadence: 'seconds' | 'minutes' = 'seconds') {
  const source = cadence === 'seconds' ? seconds : minutes;
  return React.useSyncExternalStore(active ? source.subscribe : idle, source.read, source.read);
}
