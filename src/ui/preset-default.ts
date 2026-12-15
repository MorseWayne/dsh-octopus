import type { Context } from '@deepseek-ai/cordis';
import { COORDINATOR_PRESET } from '../core/coordinator.ts';

const NS = 'agent-preset-registry';
export const MODES = ['standard', COORDINATOR_PRESET] as const;
export const isMode = (id: string | undefined): id is typeof MODES[number] => id === 'standard' || id === COORDINATOR_PRESET;
type Preset = { id: string; name?: string; isDefault: boolean; broken?: string };
export interface PresetDefaultState {
  status: 'loading' | 'ready' | 'error' | 'unavailable';
  presets: readonly Preset[];
  writable: boolean;
  saving?: string;
  error?: string;
  unconfirmed?: boolean;
  saved?: string;
}
type Reply<T> = { ok: true; value: T } | { ok: false; error: { code?: string; message: string } };
type Services = {
  remote: {
    agentPresets: { list(): Promise<Reply<{ presets: readonly Preset[] }>> };
    settings: {
      describe(): Promise<Reply<{ writable: boolean; namespaces: readonly { ns: string; revision: number }[] }>>;
      update(ns: string, value: { selectedDefault: string }, revision: number): Promise<Reply<unknown>>;
    };
    $on(event: string, listener: (namespace: string) => void): () => void;
  };
  inject(keys: string[], callback: (child: Context) => void): void;
  on(event: string, listener: () => void): () => void;
  effect(callback: () => () => void, label: string): unknown;
  connection?: { generation: { getSnapshot(): unknown; subscribe(listener: () => void): () => void } };
};
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** One instance shared by the plugin's surfaces; create inside client apply and dispose with it. */
export function createPresetDefault(ctx: Context) {
  const client = ctx as unknown as Services;
  let state: PresetDefaultState = { status: 'unavailable', presets: [], writable: false };
  let services: Services['remote'] | undefined;
  let connected = true;
  let revision: number | undefined;
  let generation = 0;
  let lifetime = 0;
  let disposed = false;
  let saving: string | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: PresetDefaultState) => {
    if (disposed) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const unavailable = () => {
    generation++;
    lifetime++;
    saving = undefined;
    revision = undefined;
    publish({ status: 'unavailable', presets: state.presets, writable: false });
  };
  async function read(): Promise<void> {
    if (disposed || !services || !connected) return;
    const remote = services;
    const token = ++generation;
    revision = undefined;
    publish({ status: 'loading', presets: state.presets, writable: false, ...(saving && { saving }) });
    try {
      const [roster, settings] = await Promise.all([remote.agentPresets.list(), remote.settings.describe()]);
      if (disposed || token !== generation) return;
      if (!roster.ok) throw roster.error;
      if (!settings.ok) throw settings.error;
      const row = settings.value.namespaces.find(item => item.ns === NS);
      if (!row || !Number.isSafeInteger(row.revision) || !roster.value.presets.length) {
        publish({ status: 'unavailable', presets: roster.value.presets, writable: false });
        return;
      }
      revision = row.revision;
      publish({ status: 'ready', presets: roster.value.presets, writable: settings.value.writable, ...(saving && { saving }) });
    } catch (error) {
      if (disposed || token !== generation) return;
      const unavailableError = typeof error === 'object' && error !== null && 'code' in error && error.code === 'gateway/invocation-unavailable';
      const detail = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : message(error);
      publish({ status: unavailableError ? 'unavailable' : 'error', presets: state.presets, writable: false, error: detail });
    }
  }
  function refresh() {
    if (disposed || !services || !connected) return;
    if (saving) return; // A write always reads back the latest roster before unlocking.
    void read();
  }
  async function select(id: string): Promise<void> {
    if (disposed || saving || !isMode(id)) return;
    const preset = state.presets.find(item => item.id === id);
    if (state.status !== 'ready' || !state.writable || revision === undefined || !services || !connected ||
        !preset || preset.broken !== undefined || preset.isDefault) return;
    const remote = services;
    const expected = revision;
    const epoch = lifetime;
    saving = id;
    generation++;
    revision = undefined;
    publish({ status: 'ready', presets: state.presets, writable: false, saving: id });
    let failure: string | undefined;
    try {
      const result = await remote.settings.update(NS, { selectedDefault: id }, expected);
      if (!result.ok) failure = result.error.message;
    } catch (error) { failure = message(error); }
    if (disposed || epoch !== lifetime) return;
    saving = undefined;
    const confirmation = generation + 1;
    await read();
    if (disposed || epoch !== lifetime || generation !== confirmation) return;
    if (failure) publish({ ...state, error: failure });
    else if (state.status === 'ready' && state.presets.some(item => item.id === id && item.isDefault)) publish({ ...state, saved: id });
    else if (state.status === 'ready') publish({ ...state, unconfirmed: true });
  }
  const stopReset = client.on('connection/reset', () => { unavailable(); refresh(); });
  client.inject(['remote.agentPresets', 'remote.settings'], child => {
    const scope = child as unknown as Services;
    const remote = scope.remote;
    if (disposed || !remote?.agentPresets || !remote.settings) return;
    services = remote;
    const stop = client.remote.$on('settings/document-updated', ns => { if (ns === NS) refresh(); });
    refresh();
    scope.effect(() => () => { stop(); if (services === remote) { services = undefined; unavailable(); } }, 'octopus: preset default services');
  });
  client.inject(['connection'], child => {
    const scope = child as unknown as Services;
    const source = scope.connection?.generation;
    if (!source) return;
    const changed = () => {
      const next = source.getSnapshot() !== undefined;
      if (next === connected) return;
      connected = next;
      if (!next) unavailable(); else refresh();
    };
    const stop = source.subscribe(changed);
    changed();
    scope.effect(() => () => { stop(); connected = false; unavailable(); }, 'octopus: preset default connection');
  });
  return {
    subscribe(listener: () => void) { if (disposed) return () => {}; listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    refresh,
    select,
    // Cordis owns the optional child scopes and their subscriptions.
    dispose() { if (disposed) return; disposed = true; generation++; lifetime++; stopReset?.(); listeners.clear(); },
  };
}
