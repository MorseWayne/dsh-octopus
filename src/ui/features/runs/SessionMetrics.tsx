import * as React from 'react';
import type { LocalAgentRunTelemetry } from '../../../core/local-agent-runs.ts';
import { buckets, formatSessionTelemetry, reportedTotal } from './session-format.ts';

export function useDismissibleDetails(ready = true) {
  const ref = React.useRef<HTMLDetailsElement>(null);
  React.useEffect(() => {
    const node = ref.current;
    if (!node || !ready) return;
    function outside(event: Event) {
      if (node?.open && !event.composedPath().includes(node)) node.open = false;
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && node?.open) {
        event.stopPropagation();
        node.open = false;
        node.querySelector('summary')?.focus();
      }
    }
    document.addEventListener('keydown', key, true);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [ready]);
  return ref;
}

export function SessionMetrics({ telemetry, zh }: { telemetry: LocalAgentRunTelemetry; zh: boolean }) {
  const ref = useDismissibleDetails();
  const { latest, cumulative } = telemetry;
  const { context, cache, tokens, percent } = formatSessionTelemetry(telemetry, zh);
  const number = (n?: number) => n == null ? '—' : n.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const labels = zh ? ['非缓存输入', '缓存读取', '缓存写入', '输出', '推理'] :
    ['Uncached input', 'Cache read', 'Cache write', 'Output', 'Reasoning'];
  const contextLabel = zh ? '上下文' : 'Context';
  const cacheLabel = zh ? '缓存' : 'Cache';
  const name = zh ? '子会话用量' : 'Session usage';
  const precision = latest?.contextPrecision === 'estimated' ? (zh ? '估算' : 'Estimated')
    : latest?.contextPrecision === 'reported' ? (zh ? '已上报' : 'Reported') : undefined;
  return <details ref={ref} className="dtr-sv-metrics">
    <summary aria-label={`${name} · ${contextLabel} ${context} · ${cacheLabel} ${cache} · ${tokens}`} title={name}>
      <svg aria-hidden="true" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="8" cy="8" r="6" opacity=".25" />
        {percent !== undefined && <circle cx="8" cy="8" r="6" pathLength="100" strokeDasharray={Math.min(percent, 100) + ' 100'} transform="rotate(-90 8 8)" />}
      </svg>
      <span>{contextLabel} {context}</span><span>·</span><span>{cacheLabel} {cache}</span><span>·</span>
      <span>{tokens}</span><span className="dtr-sv-metrics-more">{zh ? '详情' : 'Details'}</span>
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"><path d="m3 7 3-3 3 3" fill="none" stroke="currentColor" strokeWidth="1.4"/></svg>
    </summary>
    <div className="dtr-sv-usage-panel">
      <strong>{name}</strong>
      <div>{contextLabel} {precision && <small>{precision}</small>}<b>{number(latest?.contextTokens)} / {number(latest?.contextWindow)}</b></div>
      {latest?.estimatedBudget && <div>{zh ? '预计自动压缩阈值' : 'Estimated compaction threshold'}<b>{number(latest.estimatedBudget)}</b></div>}
      <div>{zh ? '缓存命中率' : 'Cache hit rate'}<b>{cache}</b></div>
      <table>
        <thead><tr><th>{zh ? 'Token 用量' : 'Tokens'}</th><th>{zh ? '本轮' : 'Latest turn'}</th><th>{zh ? '累计' : 'All turns'}</th></tr></thead>
        <tbody>{buckets.map((key, i) => <tr key={key}><th scope="row">{labels[i]}</th>
          <td>{number(latest?.[key])}</td><td>{number(cumulative[key])}</td></tr>)}</tbody>
        <tfoot><tr><th>{zh ? '总计' : 'Total'}</th><td>{number(reportedTotal(latest))}</td><td>{number(reportedTotal(cumulative))}</td></tr></tfoot>
      </table>
      {telemetry.precision === 'partial' && <p>{zh ? '统计仅包含已上报的用量。' : 'Totals include only reported usage.'}</p>}
      {!latest?.contextWindow && <p>{zh ? '执行器未上报上下文窗口大小。' : 'The executor did not report a context window.'}</p>}
      {latest?.cachedRead == null && <p>{zh ? '执行器未上报缓存读取量。' : 'The executor did not report cache reads.'}</p>}
    </div>
  </details>;
}
