import * as React from 'react';
import { OctopusSelect } from './OctopusSelect.tsx';
import { BridgeSummary, ChangeSummary, displaySize as size, useBridgePreview, type Perspective } from './ToolDisplaySummary.tsx';
import { adjustableTool, planExposure, type ExposureReason, type ExposureReport, type ExposureTool } from '../core/lazy-tool-policy.ts';
import { isKnownDshBuiltinTool, isPresetHostTool, parseMcpToolServerName, SHOW_TOOLS_NAME } from '../core/host-tool-policy.ts';
import { classifyDshTool } from '../core/agy-mcp-tool-policy.ts';
import type { ToolExposureConfig } from '../core/routing-policy.ts';
import { USAGE_SOURCES, type UsageEngine, type UsageQuery, type UsageReport, type UsageSource } from '../core/tool-usage.ts';
import { fetchToolExposure, fetchToolUsage } from './host-tools-client.ts';
import type { createPresetSession } from './preset-session.ts';

type Props = {
  session: ReturnType<typeof createPresetSession>;
  zh: boolean;
  config: ToolExposureConfig;
  saved: ToolExposureConfig | undefined;
  disabled: boolean;
  onChange(config: ToolExposureConfig): void;
  onNavigate(): void;
  revision: number | undefined;
};

function reasonText(reason: ExposureReason, zh: boolean) {
  const reasons: Record<ExposureReason, string> = {
    adaptive: zh ? '部分工具已收起。点击工具名称查看调用记录。' : 'Some tools are on demand. Select a tool to view calls.',
    native: zh ? '总控使用 DSH 原生展示。' : 'The coordinator uses native DSH declarations.',
    agy: zh ? 'AGY 总控通过反向 MCP 桥接使用宿主工具。' : 'AGY uses the coordinator’s reverse MCP bridge.',
    catalog: zh ? '尚未打开会话，当前仅管理全局偏好。' : 'No active chat. Editing global preferences.',
    standard: zh ? '普通会话沿用引擎默认设置。此处修改仅影响总控。' : 'Standard chats keep engine defaults. Changes here apply to coordinators.',
    plan: zh ? '计划模式只展示调查和协调工具。' : 'Plan mode limits tools to investigation and coordination.',
    legacy: zh ? '已有工具网关管理展示，未叠加智能按需。' : 'An existing gateway manages tool presentation.',
    unsupported: zh ? '当前模型或注册表不支持安全切换，已保留原生展示。' : 'This model or registry requires native presentation.',
    'within-budget': zh ? '可优化的工具声明未超过预算。' : 'Eligible declarations fit within the budget.',
    protected: zh ? '当前没有可继续自动收起的工具。' : 'No more tools can be folded automatically.',
  };
  return reasons[reason];
}

function toolGroup(name: string, zh: boolean) {
  const server = parseMcpToolServerName(name);
  if (server) return 'MCP · ' + server;
  if (name.startsWith('local_agent_') || name === SHOW_TOOLS_NAME) return 'Octopus';
  const group = classifyDshTool(name);
  if (group.id === 'memory_core' || group.id === 'memory_admin') return 'Mnemon';
  if (isKnownDshBuiltinTool(name) || isPresetHostTool(name) || group.id !== 'other_plugins') return 'DSH';
  return zh ? '其他工具' : 'Other tools';
}

function sourceText(source: UsageSource, zh: boolean) {
  return ({ main: zh ? '主助手' : 'Coordinator', all: zh ? '全部' : 'All',
    codex: 'Codex', agy: 'AGY', other: zh ? '其他执行者' : 'Other workers' })[source];
}

function stamp(time: number, zh: boolean) {
  return new Date(time).toLocaleString(zh ? 'zh-CN' : 'en-GB', { hour12: false });
}

function useUsage(id: string, query: UsageQuery, refresh: number) {
  const [result, setResult] = React.useState<UsageReport | 'loading'>();
  const { range, source, name, offset, engine } = query;
  React.useEffect(() => {
    if (!id) { setResult(undefined); return; }
    const controller = new AbortController();
    setResult('loading');
    void fetchToolUsage(id, query, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult(data);
    });
    return () => controller.abort();
  }, [id, range, source, name, offset, engine, refresh]);
  return result;
}

function History({ id, query, zh, session, onNavigate }: Pick<Props, 'zh' | 'session' | 'onNavigate'> & {
  id: string; query: UsageQuery;
}) {
  const [pages, setPages] = React.useState([0]);
  const usage = useUsage(id, { ...query, offset: pages.at(-1)! }, 0);
  if (!usage || usage === 'loading' || !usage.details)
    return <p role="status">{usage === 'loading' ? '…' : zh ? '暂无调用记录' : 'No call data'}</p>;
  const { records, daily, next } = usage.details;
  const count = usage.tools.find(t => t.name === query.name);
  if (!count) return <p>{zh ? '此范围内没有调用记录。' : 'No calls recorded in this range.'}</p>;
  const unknown = count.calls - count.success - count.failed;
  const max = Math.max(1, ...daily);
  return <>
    <div className="dtr-exposure-stats">
      <span>{zh ? '成功' : 'Succeeded'} <b>{count.success}</b></span>
      <span>{zh ? '失败' : 'Failed'} <b>{count.failed}</b></span>
      {unknown > 0 && <span>{zh ? '未确认' : 'Unconfirmed'} <b>{unknown}</b></span>}
      <span>{zh ? '使用轮次' : 'Turns used'} <b>{count.turns} / {usage.turns}</b></span>
      {daily.length > 0 && <span>{zh ? '日均' : 'Daily average'} <b>{(count.calls / daily.length).toFixed(1)}</b></span>}
    </div>
    {daily.length > 0 && <div className="dtr-tool-bars">
      <span>{daily.length}{zh ? ' 天前' : 'd ago'}</span>
      {[...daily].reverse().map((n, i) => <span key={i} role="img"
        aria-label={String(n)} title={String(n)} style={{ height: 2 + n / max * 24 }} />)}
      <span>{zh ? '现在' : 'Now'}</span>
    </div>}
    {records.map((record, i) => <div className="dtr-tool-record" key={i}>
      <time>{stamp(record.time, zh)}</time>
      <span>{sourceText(record.source, zh)}{record.engine && (record.engine === 'agy' ? ' · AGY' : ' · DSH')}</span>
      <span>{record.outcome === 'success' ? (zh ? '成功' : 'Succeeded') :
        record.outcome === 'failed' ? (zh ? '失败' : 'Failed') : (zh ? '未确认' : 'Unconfirmed')}</span>
      {session.canOpen(record.sessionId) && <button type="button" onClick={() => {
        if (session.open(record.sessionId)) onNavigate();
      }}>{zh ? '查看会话' : 'Open chat'}</button>}
    </div>)}
    {pages.length > 1 && <button type="button" onClick={() => setPages(pages.slice(0, -1))}>{zh ? '上一页' : 'Previous'}</button>}
    {next !== undefined && <button type="button" onClick={() => setPages([...pages, next])}>{zh ? '下一页' : 'Next'}</button>}
  </>;
}

function Manager(props: Props & { id: string; report: ExposureReport; refresh: number }) {
  const { id, report, refresh, zh, config, onChange, disabled } = props;
  const columns = [
    { value: 'name', label: zh ? '工具名称' : 'Tool name', heading: zh ? '工具 / 展示状态' : 'Tool / state' },
    { value: 'bytes', label: zh ? '声明体积' : 'Schema size', heading: zh ? '体积' : 'Size' },
    { value: 'calls', label: zh ? '调用次数' : 'Calls', heading: zh ? '次数' : 'Calls' },
    { value: 'freq', label: zh ? '使用频率' : 'Frequency', heading: zh ? '频率' : 'Usage' },
    { value: 'last', label: zh ? '最近调用' : 'Last call', heading: zh ? '最近调用' : 'Last call' },
  ] as const;
  type Column = typeof columns[number]['value'];
  const [range, setRange] = React.useState<UsageQuery['range']>('session');
  const [source, setSource] = React.useState<UsageSource>('main');
  const [filter, setFilter] = React.useState('');
  const [engine, setEngine] = React.useState<UsageEngine>('all');
  const [used, setUsed] = React.useState('');
  const [custom, setCustom] = React.useState('');
  const [perspective, setPerspective] = React.useState<Perspective>('current');
  const [search, setSearch] = React.useState('');
  const [sort, setSort] = React.useState<{ column: Column; direction: 'ascending' | 'descending' }>({
    column: 'bytes', direction: 'descending',
  });
  const [group, setGroup] = React.useState('');
  const [detail, setDetail] = React.useState('');
  const table = React.useRef<HTMLDivElement>(null);
  const ascending = sort.direction === 'ascending';
  const arrow = ascending ? '↑' : '↓';
  const nextAscending = (column: Column) => column === sort.column ? !ascending : column === 'name';
  const sortLabel = (column: Column) => nextAscending(column)
    ? (zh ? '升序排列' : 'Sort ascending') : (zh ? '降序排列' : 'Sort descending');
  const sortBy = (column: Column) => {
    setSort({ column, direction: nextAscending(column) ? 'ascending' : 'descending' });
    if (table.current) table.current.scrollTop = 0;
  };
  const usageId = report.reason === 'standard' || report.reason === 'catalog' ? '' : id;
  const usage = useUsage(usageId, { range, source, engine }, refresh);
  const stats = usage && usage !== 'loading' ? usage : undefined;
  const counts = new Map(stats?.tools.map(t => [t.name, t]));
  const overrides = config.overrides ?? {};
  const legacy = Object.keys(overrides).length > 0 && !config.scope;
  const draft = useBridgePreview(id, report, config, props.saved, legacy);
  const current = perspective === 'current';
  const isAgy = current ? report.engine === 'agy' : perspective === 'agy';
  const bridge = current ? report.published ?? report.agy : draft.display;
  const latestNative = current && report.engine === 'native' && report.lastNative
    ? new Set(report.lastNative.names) : undefined;
  const choose = (name: string, value: string) => {
    const next = { ...overrides };
    if (value === 'direct' || value === 'deferred') next[name] = value;
    else delete next[name];
    onChange({ mode: config.mode, ...(Object.keys(next).length && {
      overrides: next, ...(!legacy && { scope: 'coordinators' as const }),
    }) });
  };
  const tools = [...report.tools, ...(report.catalog ?? [])];
  const preview = planExposure(tools, report.selectorBytes ?? 0, config);
  const suggested = planExposure(tools.map(({ activatedBy, ...t }) => t), report.selectorBytes ?? 0, { mode: 'adaptive' });
  const deferred = preview.hidden.size;
  const bytes = preview.visibleBytes;
  const original = tools.reduce((n, t) => n + t.bytes, 2 + Math.max(0, tools.length - 1));
  const saving = original ? 100 * (1 - bytes / original) : 0;
  const rows = new Map<string, ExposureTool>(tools.map(t => [t.name, t]));
  if (!isAgy && (current ? report.reason === 'adaptive' : deferred > 0) && report.selectorBytes) {
    rows.set(SHOW_TOOLS_NAME, { name: SHOW_TOOLS_NAME, bytes: report.selectorBytes, state: 'direct', eligibility: 'required' });
  }
  for (const name of [...counts.keys(), ...Object.keys(overrides)]) {
    if (!rows.has(name)) rows.set(name, { name, state: 'direct', bytes: 0 });
  }
  const catalog = new Set(report.catalog?.map(t => t.name));
  const agyState = (name: string) => !draft.display || draft.display.unavailable ? 'unknown'
    : draft.display.direct.includes(name) ? 'direct' : draft.display.deferred.includes(name) ? 'deferred' : 'internal';
  const nativeState = (t: ExposureTool) => t.state === 'host' ? 'host' : preview.hidden.has(t.name) ? 'deferred' : 'direct';
  const effective = (t: ExposureTool) => {
    if (!t.bytes) return 'history';
    if (!current) return isAgy ? agyState(t.name) : nativeState(t);
    if (catalog.has(t.name)) return 'unavailable';
    if (report.reason === 'plan') return t.state;
    if (!isAgy) {
      if (latestNative && report.pending && t.state !== 'host') {
        if (latestNative.has(t.name)) return 'direct';
        if (t.state !== 'deferred') return 'pending';
      }
      return t.state;
    }
    if (!bridge || bridge.unavailable) return 'unknown';
    if (bridge.direct.includes(t.name)) return 'direct';
    if (bridge.deferred.includes(t.name)) return 'deferred';
    return report.pending && (report.agy?.direct.includes(t.name) || report.agy?.deferred.includes(t.name)) ? 'pending' : 'internal';
  };
  const groups = [...new Set([...rows.keys()].map(name => toolGroup(name, zh)))].sort();
  const stateLabel = (state: string) => ({
    host: zh ? '宿主管理' : 'Host', direct: zh ? '直接' : 'Direct', shared: zh ? '直接' : 'Direct',
    activated: zh ? '已激活' : 'Activated', deferred: zh ? '按需' : 'On demand',
    pending: zh ? '待发布' : 'Pending', internal: zh ? '引擎内部' : 'Internal', unavailable: zh ? '当前不可用' : 'Unavailable', unknown: zh ? '待确认' : 'Unknown',
    history: zh ? '仅记录' : 'History', manual: zh ? '已调整' : 'Customized', never: zh ? '未调用' : 'Unused',
  })[state];
  const metric = (t: ExposureTool) => {
    if (sort.column === 'bytes') return t.bytes || undefined;
    const item = counts.get(t.name);
    if (sort.column === 'last') return item?.last;
    if (!stats?.turns || (stats.partial && !item)) return undefined;
    // All rows share one denominator. Sort by exact turns before rounding for display.
    return sort.column === 'calls' ? item?.calls ?? 0 : item?.turns ?? 0;
  };
  const list = [...rows.values()].filter(t =>
    t.name.toLowerCase().includes(search.trim().toLowerCase()) && (!group || group === toolGroup(t.name, zh))
    && (!filter || effective(t) === filter)
    && (!custom || Object.hasOwn(overrides, t.name) === (custom === 'manual'))
    && (!used || (used === 'used' ? counts.has(t.name) : !!stats && !stats.partial && stats.turns > 0 && !counts.has(t.name) && t.bytes > 0)))
    .sort((a, b) => {
      const order = ascending ? 1 : -1;
      if (sort.column === 'name') return order * a.name.localeCompare(b.name);
      const left = metric(a), right = metric(b);
      // Keep missing values last in both directions. Zero calls is a known value.
      return Number(left === undefined) - Number(right === undefined)
        || order * ((left ?? 0) - (right ?? 0)) || a.name.localeCompare(b.name);
    });
  const nativeCurrent = current && report.engine === 'native' && report.reason !== 'plan';
  const lastPublication = current && isAgy ? report.published : undefined;
  const showAgyDraft = current && (draft.changed || report.pending) && draft.display
    && (legacy || !!draft.display.conflicts.length || !!lastPublication || (isAgy && draft.changed));
  const currentStatus = report.reason === 'legacy' || report.reason === 'unsupported' ? (zh ? '沿用宿主设置' : 'Host managed')
    : report.reason === 'plan' ? (zh ? '计划模式受限' : 'Plan mode')
    : !report.engine ? (zh ? '当前不应用' : 'Not applicable')
    : report.engine === 'agy' && !report.ready ? (zh ? '桥接未启用' : 'Bridge disabled')
    : report.engine === 'agy' ? report.pending || !report.published ? (zh ? '待引擎刷新' : 'Awaiting refresh') : (zh ? '已发布' : 'Published')
      : report.pending || !report.lastNative ? (zh ? '待下一步生效' : 'Next step') : (zh ? '已声明' : 'Declared');
  return <>
    <div className="dtr-tool-perspective" role="group" aria-label={zh ? '展示视角' : 'View'}>
      {(['current', 'native', 'agy'] as const).map(value => <button type="button" key={value}
        aria-pressed={perspective === value} onClick={() => setPerspective(value)}>
        {value === 'current' ? (zh ? '当前会话' : 'Current chat') : value === 'native' ?
          (zh ? 'DSH 原生预览' : 'DSH preview') : (zh ? 'AGY 预览' : 'AGY preview')}
      </button>)}
    </div>
    <div className="dtr-exposure-stats" role="status">
      <b>{report.engine === 'native' ? 'DSH' : report.engine?.toUpperCase()} {currentStatus}</b>
      {report.model && <span>{report.model}</span>}
      <span>{zh ? '宿主工具' : 'Host tools'} {report.tools.length}</span>
      {latestNative && <span>{zh ? '上次声明' : 'Last declared'} {latestNative.size}</span>}
      {current && isAgy && report.agy && !report.agy.unavailable && report.reason !== 'plan' && <span>
        {zh ? '内部工具' : 'Internal'} {report.tools.length - report.agy.direct.length - report.agy.deferred.length}
      </span>}
      {draft.changed && !legacy && <span>{zh ? '偏好未保存' : 'Unsaved preferences'}</span>}
      {current && report.published?.time && <span>{zh ? '上次发布' : 'Last published'} {stamp(report.published.time, zh)}</span>}
    </div>
    {legacy && <div className="dtr-note">
      <span>{zh ? '旧版偏好目前仅用于 DSH 原生总控。AGY 预览展示同步后的影响，确认后保存。' :
        'Existing preferences apply to native coordinators only. Review the AGY preview, then confirm and save.'}</span>
      <button type="button" disabled={disabled || !draft.display || !!draft.display.conflicts.length || draft.display.unavailable}
        onClick={() => onChange({ ...config, scope: 'coordinators' })}>{zh ? '同时应用到 AGY 总控' : 'Apply to AGY coordinators too'}</button>
    </div>}
    {isAgy && !(current && report.reason === 'plan') ? bridge ? <>
      <BridgeSummary display={bridge} zh={zh} preview={!current || !report.published} />
      <p className="dtr-muted">{zh ? '仅统计 DSH 反向桥接。发布表示已返回工具清单，不包含引擎自带工具。' :
        'Published means the bridge returned its list. AGY built-ins are outside these totals.'}</p>
    </> : <p>{draft.loading ? '…' : zh ? '暂无 AGY 预览' : 'AGY preview unavailable'}</p>
    : (!current || nativeCurrent || !report.engine && !['standard', 'catalog'].includes(report.reason)) && <>
      <div className="dtr-exposure-stats" aria-live="polite">
        <span>{zh ? '预计直接' : 'Direct preview'} <b>{tools.length - deferred + Number(deferred > 0)}</b></span>
        <span>{zh ? '按需' : 'On demand'} <b>{deferred}</b></span>
        <span>{zh ? '声明体积' : 'Schema size'} <b>{size(original)} → {size(bytes)}</b></span>
        {saving > 0 && <span>{zh ? '节省' : 'Saved'} <b>{saving.toFixed(1)}%</b></span>}
      </div>
      <p className="dtr-muted">{zh ? '按草稿估算 JSON 体积。当前会话列按已保存设置显示。' :
        'Draft JSON estimate. Current chat rows reflect saved settings.'}</p>
    </>}
    {showAgyDraft && draft.display &&
      <BridgeSummary display={draft.display} zh={zh} preview />}
    {report.agy?.conflicts.length && report.published && current && !showAgyDraft ?
      <p role="status" className="dtr-warning">{zh ? '部分直出偏好已回退，超出预算' : 'Some pins reverted to defaults due to the budget'} · {report.agy.conflicts.join(', ')}</p> : null}
    {report.history && <ChangeSummary history={report.history} zh={zh} />}
    <div className="dtr-tool-controls">
      <OctopusSelect aria-label={zh ? '统计范围' : 'Time range'} value={range} onChange={v => setRange(v as UsageQuery['range'])}
        options={[
          { value: 'session', label: zh ? '当前会话' : 'This chat' },
          { value: '7', label: zh ? '同目录 · 近 7 天' : 'Same directory · 7 days' },
          { value: '30', label: zh ? '同目录 · 近 30 天' : 'Same directory · 30 days' },
        ]} />
      <OctopusSelect aria-label={zh ? '调用来源' : 'Caller'} value={source} onChange={v => { setSource(v as UsageSource); setEngine('all'); }}
        options={USAGE_SOURCES.map(value => ({ value, label: sourceText(value, zh) }))} />
      <div className="dtr-tool-sort">
        <OctopusSelect aria-label={zh ? '排序' : 'Sort'} value={sort.column} options={columns}
          onChange={value => { if (value !== sort.column) sortBy(value as Column); }} />
        <button type="button" aria-label={sortLabel(sort.column)} title={sortLabel(sort.column)}
          onClick={() => sortBy(sort.column)}>{arrow}</button>
      </div>
      <input type="search" placeholder={zh ? '搜索工具' : 'Find a tool'} aria-label={zh ? '搜索工具' : 'Find a tool'}
        value={search} onChange={e => setSearch(e.target.value)} />
      <OctopusSelect aria-label={zh ? '工具分组' : 'Tool group'} value={group} onChange={setGroup}
        options={[{ value: '', label: zh ? '全部分组' : 'All groups' }, ...groups.map(value => ({ value, label: value }))]} />
      <OctopusSelect aria-label={zh ? '展示状态' : 'Display state'} value={filter} onChange={setFilter}
        options={[{ value: '', label: zh ? '全部状态' : 'All states' },
          ...['direct', 'deferred', 'activated', 'host', 'internal', 'unavailable', 'pending', 'history'].map(value =>
            ({ value, label: stateLabel(value)! }))]} />
      <OctopusSelect aria-label={zh ? '主助手引擎' : 'Main engine'} value={engine}
        disabled={source !== 'main' && source !== 'all'} onChange={v => setEngine(v as UsageEngine)}
        options={[{ value: 'all', label: zh ? '全部引擎' : 'All engines' },
          { value: 'native', label: zh ? 'DSH 原生' : 'Native DSH' }, { value: 'agy', label: 'AGY' }]} />
      <OctopusSelect aria-label={zh ? '使用情况' : 'Usage filter'} value={used} onChange={setUsed}
        options={[{ value: '', label: zh ? '全部使用情况' : 'Any usage' },
          { value: 'used', label: zh ? '已调用' : 'Used' }, { value: 'never', label: stateLabel('never')! }]} />
      <OctopusSelect aria-label={zh ? '配置状态' : 'Preferences'} value={custom} onChange={setCustom}
        options={[{ value: '', label: zh ? '全部偏好' : 'All preferences' },
          { value: 'manual', label: stateLabel('manual')! }, { value: 'auto', label: zh ? '跟随智能' : 'Auto' }]} />
    </div>
    <p className="dtr-muted" role="status">{stats ? <>
      {stats.sessions} {zh ? '个会话' : 'chats'} · {stats.turns} {zh ? '轮' : 'turns'} · {zh ? '频率按使用轮次占比计算' : 'Frequency is the share of turns using the tool'}
      {range !== 'session' && stats.since !== null && <span>{(zh ? ' · 首条记录 ' : ' · First record ') + stamp(stats.since, zh)}</span>}
      {stats.partial && <strong>{zh ? ' · 部分会话不可用' : ' · Partial data'}</strong>}
      {source !== 'main' && <span><br />{zh ? '子助手仅统计共享工具。' : 'Workers include shared tools only. '}
        {stats.workerSince === null ? (zh ? '暂无子助手记录。' : 'No worker records.') :
          (zh ? '首条记录 ' : 'First record ') + stamp(stats.workerSince, zh)}</span>}
    </> : usage === 'loading' ? '…' : zh ? '暂无调用统计' : 'Usage unavailable'}</p>
    <div className="dtr-exposure-tools" ref={table}>
      <table aria-label={zh ? '工具展示与调用统计' : 'Tool display and usage'}>
        <thead className="dtr-tool-head">
          <tr>
            {columns.map(({ value, label, heading }) =>
              <th key={value} scope="col" aria-sort={sort.column === value ? sort.direction : undefined}>
                <button type="button" aria-label={label} title={sortLabel(value)} onClick={() => sortBy(value)}>
                  {heading}<span aria-hidden="true">{sort.column === value ? arrow : '↕'}</span>
                </button>
              </th>)}
            <th scope="col">{zh ? '展示策略' : 'Display'}</th>
          </tr>
        </thead>
        {list.map(t => {
          const count = counts.get(t.name);
          const known = !!stats?.turns && (!stats.partial || !!count);
          const override = Object.hasOwn(overrides, t.name) ? overrides[t.name] : undefined;
          const adjustable = adjustableTool(t);
          const automatic = isAgy ? report.agyDefaultDirect?.includes(t.name) ? 'direct' : 'deferred'
            : suggested.hidden.has(t.name) ? 'deferred' : 'direct';
          const open = detail === t.name;
          const title = t.eligibility === 'host' ? (zh ? '由 DSH 管理' : 'Managed by DSH')
            : t.eligibility === 'required' || t.name === SHOW_TOOLS_NAME ? (zh ? '系统保留' : 'Required')
            : !t.bytes ? (zh ? '不在当前清单' : 'Not available')
            : (zh ? '智能建议 · ' : 'Default · ') + stateLabel(automatic);
          return <tbody className="dtr-tool-item" key={t.name}>
            <tr className="dtr-tool-line">
              <td>
                <button type="button" className="dtr-tool-name" aria-expanded={open} onClick={() => setDetail(open ? '' : t.name)}>
                  <code dir="ltr">{t.name}</code></button>
                <small>{stateLabel(effective(t))}{isAgy && current && !report.published && report.reason !== 'plan' && t.bytes > 0 && (zh ? ' · 预估' : ' · Preview')}{isAgy && bridge?.compressed.includes(t.name) && (zh ? ' · 已压缩' : ' · Compressed')}{t.shared && (zh ? ' · 可共享' : ' · Shared')}{override && (zh ? ' · 已调整' : ' · Custom')}</small>
              </td>
              <td data-label={columns[1].heading}>{t.bytes ? size(t.bytes) : '—'}</td>
              <td data-label={columns[2].heading}>{known ? count?.calls ?? 0 : '—'}</td>
              <td data-label={columns[3].heading}>{known ? (100 * (count?.turns ?? 0) / stats.turns).toFixed(1) + '%' : '—'}</td>
              <td data-label={columns[4].heading}>{count ? stamp(count.last, zh) : known ? stateLabel('never') : '—'}</td>
              <td>
                {(adjustable || override) && <OctopusSelect value={override ?? 'auto'} disabled={disabled}
                  aria-label={(zh ? '展示策略 ' : 'Display ') + t.name} onChange={v => choose(t.name, v)}
                  align="end" searchable={false} size="sm" options={[
                    { value: 'auto', label: zh ? '跟随智能' : 'Auto' },
                    { value: 'direct', label: zh ? '始终直接' : 'Always direct', disabled: !adjustable },
                    { value: 'deferred', label: zh ? '按需展示' : 'On demand', disabled: !adjustable },
                  ]} />}
                <small>{title}</small>
              </td>
            </tr>
            {open && <tr><td colSpan={columns.length + 1}>
              <div className="dtr-tool-history">
                {adjustable && <p>{zh ? '草稿预览' : 'Draft'} · DSH {stateLabel(nativeState(t))} · AGY {stateLabel(agyState(t.name))}</p>}
                <p>{toolGroup(t.name, zh)} · {title} · {override === 'deferred'
                  ? (zh ? 'DSH 按轮次激活，AGY 通过网关调用' : 'One DSH turn or the AGY gateway')
                  : t.eligibility === 'manual' ? (zh ? '保留插件或宿主指引' : 'Keeps host or plugin guidance')
                    : adjustable ? (zh ? '按声明大小和预算计算' : 'Based on size and budget')
                      : (zh ? '由宿主、控制入口或工具依赖决定' : 'Host, control or tool dependency')}</p>
                {usageId && <History key={[range, source, engine, refresh].join('/')} {...props} query={{ range, source, engine, name: t.name }} />}
              </div>
            </td></tr>}
          </tbody>;
        })}
      </table>
      {!list.length && <p>{zh ? '没有匹配的工具' : 'No matching tools'}</p>}
    </div>
  </>;
}

function LiveReport(props: Props & { id: string; activity: string }) {
  const { id, revision, zh, activity } = props;
  const [refresh, retry] = React.useReducer(n => n + 1, 0);
  const [report, setReport] = React.useState<ExposureReport>();
  const [version, updateVersion] = React.useReducer(n => n + 1, 0);
  const [loading, setLoading] = React.useState(true);
  React.useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void fetchToolExposure(id, { signal: controller.signal }).then(async data => {
      if (!data && id && !controller.signal.aborted) data = await fetchToolExposure('', { signal: controller.signal });
      if (!controller.signal.aborted) { setReport(data); updateVersion(); setLoading(false); }
    });
    return () => controller.abort();
  }, [id, revision, refresh, activity]);
  return <div className="dtr-exposure-report">
    <button type="button" onClick={retry} disabled={loading}>{zh ? '刷新' : 'Refresh'}</button>
    {report ? <>
      <p>{reasonText(report.reason, zh)}</p>
      <Manager {...props} id={report.reason === 'catalog' ? '' : id} report={report} refresh={version} />
    </> : <p role="status">{loading ? '…' : zh ? '无法读取当前会话，请刷新重试。' : 'Session unavailable. Refresh to retry.'}</p>}
  </div>;
}

export function ToolExposure(props: Props) {
  const { session, zh, config, disabled, onChange } = props;
  const group = React.useId();
  const { seat } = React.useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const [open, setOpen] = React.useState(false);
  return <section className="dtr-presets dtr-exposure" aria-labelledby={group}>
    <div className="dtr-preset-heading">
      <h3 id={group}>{zh ? '工具展示' : 'Tool display'}</h3>
      <span>{zh ? '全局总控偏好 · DSH 与 AGY' : 'Coordinator preferences · DSH and AGY'}</span>
    </div>
    <div role="radiogroup" aria-labelledby={group} className="dtr-preset-options">
      {(['adaptive', 'native'] as const).map(value => <label key={value} className="dtr-preset-choice" data-selected={config.mode === value}>
        <input type="radio" name={group} value={value} checked={config.mode === value} disabled={disabled}
          onChange={() => onChange({ ...config, mode: value })} />
        <span>{value === 'adaptive' ? <>
          <strong>{zh ? '智能按需（默认）' : 'Adaptive (default)'}</strong>
          <span>{zh ? '按引擎优化声明，可指定常驻或按需工具。' : 'Use engine-specific defaults, pins and on-demand preferences.'}</span>
        </> : <>
          <strong>{zh ? '跟随引擎默认' : 'Engine defaults'}</strong>
          <span>{zh ? '可继续编辑偏好，切回智能按需后应用。' : 'Preferences stay editable and resume in Adaptive mode.'}</span>
        </>}</span>
      </label>)}
    </div>
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{zh ? '工具管理与调用统计' : 'Manage tools and view usage'}</summary>
      {open && <>
        <LiveReport key={seat?.id ?? ''} {...props} id={seat?.id ?? ''} activity={[seat?.preset, seat?.activity].join('/')} />
        {Object.keys(config.overrides ?? {}).length > 0 && <button type="button" disabled={disabled}
          onClick={() => onChange({ mode: config.mode })}>{zh ? '恢复全部工具的智能默认值' : 'Reset all tool preferences'}</button>}
      </>}
    </details>
  </section>;
}
