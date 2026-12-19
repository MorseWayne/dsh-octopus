import * as React from 'react';
import type { BridgeDisplay, ExposureHistory, ExposureReport } from '../core/lazy-tool-policy.ts';
import type { ToolExposureConfig } from '../core/routing-policy.ts';
import { fetchToolExposure } from './host-tools-client.ts';

export type Perspective = 'current' | 'native' | 'agy';

export function displaySize(bytes: number) {
  return bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KiB';
}

function conflict(display: BridgeDisplay, zh: boolean) {
  if (display.unavailable) return zh ? 'AGY 必需声明已超出预算，请检查宿主工具。' : 'Required AGY declarations exceed the budget.';
  if (display.conflicts.length) return (zh ? 'AGY 压缩后仍超出预算，以下直接展示偏好无法应用。请改为跟随智能或按需展示。' :
    'AGY cannot fit these pins after compression. Choose Auto or On demand. ') + display.conflicts.join(', ');
}

/** Run on Save even after the user has left the display panel. */
export async function validateToolDisplay(id: string, draft: ToolExposureConfig, zh: boolean) {
  const options = { draft, signal: AbortSignal.timeout(10000) };
  const result = await fetchToolExposure(id, options) ?? (id ? await fetchToolExposure('', options) : undefined);
  if (!result?.agy) return zh ? '无法校验 AGY 声明预算，请刷新工具清单。' : 'Cannot check the AGY budget. Refresh the tool list.';
  return conflict(result.agy, zh);
}

export function useBridgePreview(id: string, report: ExposureReport, draft: ToolExposureConfig,
  saved: ToolExposureConfig | undefined, legacy: boolean) {
  const serialized = JSON.stringify(legacy ? { ...draft, scope: 'coordinators' } : draft);
  const changed = serialized !== JSON.stringify(saved ?? { mode: 'adaptive' });
  const [result, setResult] = React.useState<{ key: string; data: BridgeDisplay | undefined }>();
  React.useEffect(() => {
    if (!changed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchToolExposure(id, { signal: controller.signal, draft: JSON.parse(serialized) }).then(response => {
        if (!controller.signal.aborted) setResult({ key: serialized, data: response?.agy });
      });
    }, 160);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [id, serialized, changed, report]);
  return {
    changed,
    loading: changed && result?.key !== serialized,
    display: changed ? (result?.key === serialized ? result.data : undefined) : report.agy,
  };
}

export function BridgeSummary({ display, zh, preview }: { display: BridgeDisplay; zh: boolean; preview: boolean }) {
  const issue = conflict(display, zh);
  const { direct, deferred, gateways, estimatedBytes, originalBytes, budget } = display;
  return <div className="dtr-bridge-summary">
    <div className="dtr-exposure-stats">
      <b>AGY · {preview ? (zh ? '预估' : 'Preview') : (zh ? '已发布' : 'Published')}</b>
      <span>{zh ? '直接' : 'Direct'} <b>{direct.length}</b></span>
      <span>{zh ? '按需' : 'On demand'} <b>{deferred.length}</b></span>
      <span>{zh ? '网关' : 'Gateways'} <b>{gateways.length}</b></span>
      <span>{zh ? '声明合计' : 'Declarations'} <b>{direct.length + gateways.length}</b></span>
    </div>
    <progress max={budget} value={estimatedBytes} aria-label={zh ? 'AGY 声明预算' : 'AGY declaration budget'} />
    <div className="dtr-exposure-stats">
      <span>{zh ? '预计占用' : 'Estimated'} <b>{estimatedBytes.toLocaleString()} / {budget.toLocaleString()} B</b> · {(100 * estimatedBytes / budget).toFixed(1)}%</span>
      <span>{zh ? '按需名称目录' : 'Name index'} {displaySize(display.catalogBytes)}</span>
      {display.compressed.length > 0 && <span>{zh ? '已压缩描述' : 'Descriptions shortened'} · {display.compressed.length} · {displaySize(originalBytes)} → {displaySize(estimatedBytes)}</span>}
    </div>
    {issue && <p role="alert" className="dtr-warning">{issue}</p>}
  </div>;
}

export function ChangeSummary({ history: h, zh }: { history: ExposureHistory; zh: boolean }) {
  const same = h.previousEngine === h.engine;
  const bridge = same && h.engine === 'agy';
  const engine = (kind: string) => kind === 'agy' ? 'AGY' : 'DSH';
  return <details className="dtr-tool-changes">
    <summary>{zh ? '最近一次声明变化' : 'Last declaration change'} · {new Date(h.time).toLocaleString(zh ? 'zh-CN' : 'en-GB')} · {h.replay ?
      (zh ? '按历史清单复算' : 'Reconstructed') : (zh ? '已记录' : 'Recorded')}</summary>
    <div className="dtr-exposure-stats">
      <span>{zh ? '宿主声明' : 'Host declarations'} {h.before.host} → {h.after.host}</span>
      {!same && <span>{engine(h.previousEngine)} → {engine(h.engine)}</span>}
      {same && <span>{zh ? '直接工具' : 'Direct tools'} {h.before.direct} → {h.after.direct}</span>}
      {bridge && <span>{zh ? '按需' : 'On demand'} {h.before.deferred} → {h.after.deferred}</span>}
      {same && <span>{zh ? '入口' : 'Gateways'} {h.before.gateways} → {h.after.gateways}</span>}
      {same && <span>{zh ? '声明估算' : 'Estimated size'} {h.before.bytes} → {h.after.bytes} B</span>}
      {bridge && <span>{zh ? '名称目录' : 'Name index'} {h.before.catalogBytes} → {h.after.catalogBytes} B</span>}
    </div>
    {h.replay && <p>{zh ? '旧记录缺少发布摘要，按当前引擎默认规则估算。' : 'Missing publication records use current engine defaults.'}</p>}
    {h.added.length > 0 && <p>+{h.added.length} · {h.added.join(', ')}</p>}
    {h.removed.length > 0 && <p>−{h.removed.length} · {h.removed.join(', ')}</p>}
  </details>;
}
