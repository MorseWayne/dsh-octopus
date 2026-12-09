import * as React from 'react';
import { resolveActiveRegistry } from '../core/active-registry.ts';
import type { RoutingConfig } from '../core/routing-policy.ts';
import { effectiveLocalAgentsConfig, localDiscoveryKey, type LocalAgentStatus } from '../core/local-agents.ts';
import {
  isLocalAgentRunLive,
  type LocalAgentPreviewSelection,
  type LocalAgentPreviewRequest,
} from '../core/local-agent-runs.ts';
import { localStatusView } from './local-agent-status.ts';
import { previewWorkbenchRoute, startWorkbenchRun, useLocalAgentRuns } from './local-agent-runs-client.ts';
import { backToChat, openWorkbench, workbenchNavigation } from './octopus-navigation.ts';
import { AgyAcpSettingsSection } from './agy/index.ts';
import { LocalAgentSessionInner } from './LocalAgentSessionView.tsx';
import type { Translate } from './settings-copy.ts';
import { workbenchStyles } from './octopus-styles.ts';

const tabOrder = ['tasks', 'agents', 'routing'] as const;
const launchLabels = {
  tasks: 'octopusLaunchTasks',
  agents: 'octopusLaunchAgents',
  routing: 'octopusLaunchRouting',
} as const;
const filterLabels = { all: 'octopusAll', live: 'octopusLive', changes: 'octopusPending' } as const;
const tabs = { tasks: 'octopusTasks', agents: 'octopusAgents', routing: 'octopusRouting' } as const;
type Props = { t: Translate; config: RoutingConfig; editor: React.ReactNode };
function useAdapters(config: RoutingConfig) {
  const store = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(config.localAgents)));
  const state = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  React.useEffect(() => {
    void store.load(false);
  }, [store]);
  return state;
}

export function OctopusIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M4.5 10V8a5.5 5.5 0 0111 0v2c0 2 2 3 3 1M5 9.5c0 3-2 4.5-3.5 3M7 12c0 4-2 5-3.5 4M10 12.5v4M13 12c0 4 2 5 3.5 4" />
      <path d="M8 8h.1M12 8h.1" strokeWidth="2" />
    </svg>
  );
}
export function ActiveRunsBadge() {
  const count = useLocalAgentRuns().runs.filter((r) => isLocalAgentRunLive(r.phase)).length;
  return count > 0 ? (
    <span
      style={{
        fontVariantNumeric: 'tabular-nums',
        fontSize: 12,
        padding: '1px 6px',
        borderRadius: 8,
        background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15))',
      }}
    >
      {count}
    </span>
  ) : null;
}

export function WorkbenchLauncher({ t, config, editor }: Props) {
  const adapters = useAdapters(config);
  const runs = useLocalAgentRuns();
  const [inline, setInline] = React.useState(false);
  const ready = adapters.agents?.filter((a) => a.enabled && a.available);
  return (
    <section className="oct-launch">
      <style>{workbenchStyles}</style>
      <h2>{t('title')}</h2>
      <p>
        {config.reviewed ? t('legacyMode') : config.smart ? t('octopusSmart') : t('octopusFixed')} ·{' '}
        {effectiveLocalAgentsConfig(config.localAgents).priority}
      </p>
      <p>
        {adapters.error ??
          (ready
            ? t('octopusReady', {
                adapters: ready.length,
                accounts: ready.flatMap((a) => a.accounts ?? []).filter((a) => a.signedIn).length,
              })
            : t('localAgentsRefreshing'))}
        {' · '}
        {runs.error ?? t('octopusActive', { count: runs.runs.filter((r) => isLocalAgentRunLive(r.phase)).length })}
      </p>
      <nav>
        {tabOrder.map((tab) => (
          <button key={tab} onClick={() => openWorkbench(tab)}>
            {t(launchLabels[tab])}
          </button>
        ))}
      </nav>
      <details onToggle={(e) => setInline(e.currentTarget.open)}>
        <summary>{t('octopusInline')}</summary>
        {inline && editor}
      </details>
    </section>
  );
}

function TaskForm({
  simulator,
  config,
  agents,
  t,
}: {
  simulator?: boolean;
  config: RoutingConfig;
  agents: readonly LocalAgentStatus[];
  t: Translate;
}) {
  const categories = React.useMemo(() => resolveActiveRegistry(config), [config]);
  const [agent, setAgent] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [selection, setSelection] = React.useState<LocalAgentPreviewSelection>();
  const accounts = [
    ...new Set(
      agents.filter((a) => !agent || a.id === agent).flatMap((a) => a.accounts?.map((ac) => ac.accountId) ?? []),
    ),
  ];
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (key: string) => String(fields.get(key) ?? '').trim();
    const args: LocalAgentPreviewRequest = {};
    for (const key of ['agent', 'accountId', 'model', 'effort', 'category', 'workload'] as const)
      if (value(key)) args[key] = value(key);
    const depth = value('depth');
    if (depth === 'complex' || depth === 'routine') args.depth = depth;
    const writeMode = value('writeMode');
    if (writeMode === 'workspace-write' || writeMode === 'read-only' || writeMode === 'worktree')
      args.writeMode = writeMode;
    const approval = value('approvalPolicy');
    if (approval === 'auto' || approval === 'review' || approval === 'file-only') args.approvalPolicy = approval;
    if (fields.has('strict')) args.requiresStrictReadOnly = true;
    if (fields.has('resume')) args.requiresResume = true;
    setBusy(true);
    setError('');
    setSelection(undefined);
    try {
      if (simulator) setSelection((await previewWorkbenchRoute(args)).selection);
      else {
        const result = await startWorkbenchRun({
          ...args,
          prompt: value('prompt'),
          ...(value('cwd') ? { cwd: value('cwd') } : {}),
        });
        form.reset();
        setAgent('');
        openWorkbench('tasks', result.runId);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const pins = (
    <>
      <label>
        {t('octopusExecutor')}
        <select name="agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">Auto</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('octopusAccount')}
        <select name="accountId" key={agent}>
          <option value="">Auto</option>
          {accounts.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </label>
    </>
  );
  return (
    <form
      className="oct-form"
      onSubmit={submit}
      onChange={() => {
        setSelection(undefined);
        setError('');
      }}
    >
      <fieldset disabled={busy}>
        {!simulator && (
          <label>
            {t('octopusGoal')}
            <textarea name="prompt" required rows={3} placeholder={t('octopusPrompt')} />
          </label>
        )}
        <label>
          {t('localAgentsFactCategory')}
          <select name="category" defaultValue={categories.byId.has('deep') ? 'deep' : categories.entries[0]?.id}>
            {categories.entries.map((c) => (
              <option key={c.id} value={c.id}>
                {t('language') === 'zh' ? c.nameZh : c.nameEn}
              </option>
            ))}
          </select>
        </label>
        {simulator ? (
          <>
            {pins}
            <label>
              {t('octopusDepth')}
              <select name="depth">
                <option>routine</option>
                <option>complex</option>
              </select>
            </label>
            <label>
              {t('octopusWorkload')}
              <select name="workload">
                {['repository-code', 'general', 'terminal', 'visual', 'prose'].map((w) => (
                  <option key={w}>{w}</option>
                ))}
              </select>
            </label>
            <label>
              <input type="checkbox" name="strict" />
              {t('octopusStrict')}
            </label>
            <label>
              <input type="checkbox" name="resume" />
              {t('octopusResume')}
            </label>
          </>
        ) : (
          <details>
            <summary>{t('octopusAdvanced')}</summary>
            {pins}
            <label>
              {t('localAgentsFactModel')}
              <input name="model" placeholder="Auto" />
            </label>
            <label>
              {t('octopusEffort')}
              <input name="effort" placeholder="Auto" />
            </label>
            <label>
              {t('localAgentsFactMode')}
              <select name="writeMode">
                <option value="">{t('octopusDefaultWrite')}</option>
                {['worktree', 'read-only', 'workspace-write'].map((w) => (
                  <option key={w}>{w}</option>
                ))}
              </select>
            </label>
            <label>
              {t('octopusApproval')}
              <select name="approvalPolicy">
                <option value="">{t('octopusDefault')}</option>
                {['auto', 'review', 'file-only'].map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label>
              {t('octopusCwd')}
              <input name="cwd" placeholder="cwd" />
            </label>
          </details>
        )}
        <button className="oct-primary" disabled={busy || !categories.entries.length}>
          {busy ? '…' : t(simulator ? 'octopusSimulate' : 'octopusStart')}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {selection && (
        <section aria-live="polite">
          <strong>
            {[selection.agentLabel, selection.accountId, selection.model, selection.effort]
              .filter(Boolean)
              .join(' · ')}
          </strong>
          <p>{selection.explanation.summary}</p>
          <p>
            {selection.writeBoundary} · {selection.approvalPolicy}
          </p>
          {selection.explanation.excluded.length > 0 && (
            <ul>
              {selection.explanation.excluded.map((e, i) => (
                <li key={i}>{[e.agent, e.accountId, e.reason, e.detail].filter(Boolean).join(' · ')}</li>
              ))}
            </ul>
          )}
        </section>
      )}
    </form>
  );
}

export function OctopusWorkbench({ t, config, editor, agentsEditor }: Props & { agentsEditor: React.ReactNode }) {
  const { activeTab, selectedRunId } = React.useSyncExternalStore(
    workbenchNavigation.subscribe,
    workbenchNavigation.snapshot,
    workbenchNavigation.snapshot,
  );
  const list = useLocalAgentRuns();
  const adapters = useAdapters(config);
  const [filter, setFilter] = React.useState('all');
  const runs = list.runs.filter(
    (r) =>
      filter === 'all' ||
      (filter === 'live'
        ? isLocalAgentRunLive(r.phase)
        : r.worktree?.status === 'active' && !isLocalAgentRunLive(r.phase)),
  );
  const selected = selectedRunId ?? runs[0]?.runId;
  return (
    <main className="oct-workbench">
      <style>{workbenchStyles}</style>
      <header className="oct-bar">
        <h1>
          <OctopusIcon /> {t('octopusWorkbenchTitle')}
        </h1>
        <button onClick={backToChat}>{t('octopusBack')}</button>
      </header>
      <nav className="oct-tabs">
        {tabOrder.map((tab) => (
          <button
            key={tab}
            aria-current={activeTab === tab ? 'page' : undefined}
            onClick={() => openWorkbench(tab)}
          >
            {t(tabs[tab])}
          </button>
        ))}
      </nav>
      {activeTab === 'tasks' ? (
        <div className="oct-tasks">
          <aside className="oct-rail">
            <details open>
              <summary>{t('octopusNew')}</summary>
              <TaskForm config={config} agents={adapters.agents ?? []} t={t} />
            </details>
            <h3>{t('octopusParallel')}</h3>
            <div className="oct-filters">
              {(['all', 'live', 'changes'] as const).map((key) => (
                <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                  {t(filterLabels[key])}
                </button>
              ))}
            </div>
            {list.error && <p role="alert">{list.error}</p>}
            {adapters.error && <p role="alert">{adapters.error}</p>}
            {runs.map((run) => (
              <button
                className="oct-run"
                key={run.runId}
                aria-pressed={run.runId === selected}
                onClick={() => openWorkbench('tasks', run.runId)}
              >
                <small data-live={isLocalAgentRunLive(run.phase)}>● {run.phase}</small>
                <strong>{run.description}</strong>
                <span>{[run.agentLabel, run.model, run.accountId].filter(Boolean).join(' · ')}</span>
                <small>
                  {[run.evidence?.writeBoundary, run.evidence?.approvalPolicy].filter(Boolean).join(' · ')}
                </small>
                {run.worktree && <code>{run.worktree.branch}</code>}
              </button>
            ))}
          </aside>
          {selected ? (
            <LocalAgentSessionInner workbench key={selected} runId={selected} t={t} />
          ) : (
            <p className="oct-empty">{t('octopusEmpty')}</p>
          )}
        </div>
      ) : (
        <div className="oct-page" key={activeTab}>
          {activeTab === 'agents' ? (
            <>
              {agentsEditor}
              <h2>Antigravity ACP</h2>
              <AgyAcpSettingsSection />
            </>
          ) : (
            <>
              <h2>{t('octopusSandbox')}</h2>
              <TaskForm simulator config={config} agents={adapters.agents ?? []} t={t} />
              {editor}
            </>
          )}
        </div>
      )}
    </main>
  );
}
