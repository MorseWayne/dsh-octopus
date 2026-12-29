import * as React from 'react';
import { tokenSplit, type AnalyticsSeriesPoint } from '../../../core/analytics.ts';
import {
  type analyticsClock,
  formatCostUsd,
  formatBucketLabel,
  formatCompactNumber,
  formatDurationCompact,
  formatPercent,
  formatTokenCount,
  type AnalyticsLocale,
} from './analytics-client.ts';

export interface MiniSparklineProps {
  values: readonly number[];
  width?: number;
  height?: number;
  color?: string;
  ariaLabel?: string;
}

export function MiniSparkline({
  values,
  width = 88,
  height = 30,
  color = 'var(--oct-an-c-primary)',
  ariaLabel,
}: MiniSparklineProps): React.ReactElement {
  const rawId = React.useId();
  const gradId = `oct-spark-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const padX = 3;
  const padY = 4;
  const plotW = Math.max(1, width - padX * 2);
  const plotH = Math.max(1, height - padY * 2);

  if (!values.length) {
    return (
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden={!ariaLabel} aria-label={ariaLabel}>
        <line
          x1={padX}
          y1={height - padY}
          x2={width - padX}
          y2={height - padY}
          stroke="var(--oct-an-c-grid)"
          strokeWidth="1.2"
          strokeDasharray="2 3"
        />
      </svg>
    );
  }

  const max = Math.max(...values, 1);
  const points = values.map((val, idx) => {
    const x = values.length === 1 ? width / 2 : padX + (idx / (values.length - 1)) * plotW;
    const y = padY + plotH - (Math.max(0, val) / max) * plotH;
    return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)), val };
  });

  const linePath = points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x},${pt.y}`)
    .join(' ');
  const areaPath = points.length > 1
    ? `${linePath} L${points[points.length - 1]!.x},${height - padY} L${points[0]!.x},${height - padY} Z`
    : '';
  const last = points[points.length - 1]!;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role={ariaLabel ? 'img' : undefined}
      aria-hidden={!ariaLabel}
      aria-label={ariaLabel}
      style={{ flex: 'none', overflow: 'visible' }}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.26" />
          <stop offset="100%" stopColor={color} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
      {points.length > 1 && (
        <path
          d={linePath}
          fill="none"
          stroke={color}
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      <circle cx={last.x} cy={last.y} r="2.4" fill={color} />
    </svg>
  );
}

export interface MiniRingProps {
  fraction: number | null;
  size?: number;
  strokeWidth?: number;
  color?: string;
  ariaLabel?: string;
}

export function MiniRing({
  fraction,
  size = 40,
  strokeWidth = 4.5,
  color = 'var(--oct-an-c-success)',
  ariaLabel,
}: MiniRingProps): React.ReactElement {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const clamped = fraction === null || !Number.isFinite(fraction) ? 0 : Math.max(0, Math.min(1, fraction));
  const dashOffset = circumference * (1 - clamped);
  const center = size / 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role={ariaLabel ? 'img' : undefined}
      aria-hidden={!ariaLabel}
      aria-label={ariaLabel}
      style={{ flex: 'none' }}
    >
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke="var(--oct-surface-hover)"
        strokeWidth={strokeWidth}
      />
      {fraction !== null && clamped > 0 && (
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform={`rotate(-90 ${center} ${center})`}
          style={{ transition: 'stroke-dashoffset 260ms var(--oct-ease)' }}
        />
      )}
    </svg>
  );
}

export interface StackedSegment {
  key: string;
  label: string;
  value: number;
  color: string;
  formatted?: string;
}

export interface StackedBarProps {
  segments: readonly StackedSegment[];
  height?: number;
  showLegend?: boolean;
  ariaLabel?: string;
}

export function StackedBar({
  segments,
  height = 8,
  showLegend = false,
  ariaLabel,
}: StackedBarProps): React.ReactElement {
  const visible = segments.filter(seg => seg.value > 0);
  const total = visible.reduce((sum, seg) => sum + seg.value, 0);

  return (
    <div className="oct-an-stack-wrap">
      <div
        className="oct-an-stack-track"
        style={{ height }}
        role={ariaLabel ? 'img' : undefined}
        aria-label={ariaLabel}
      >
        {total > 0 && visible.map(seg => {
          const pct = (seg.value / total) * 100;
          return (
            <div
              key={seg.key}
              className="oct-an-stack-seg"
              title={`${seg.label}: ${seg.formatted ?? formatCompactNumber(seg.value)}`}
              style={{ width: `${pct.toFixed(3)}%`, background: seg.color }}
            />
          );
        })}
      </div>
      {showLegend && visible.length > 0 && (
        <div className="oct-an-stack-legend">
          {visible.map(seg => (
            <span key={seg.key} className="oct-an-legend-item">
              <span className="oct-an-legend-swatch" style={{ background: seg.color }} aria-hidden="true" />
              <span>{seg.label}</span>
              <strong>{seg.formatted ?? formatCompactNumber(seg.value)}</strong>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export type TrendMetric = 'runs' | 'tokens' | 'cost' | 'duration';

export interface ActivityTrendLabels {
  completed: string;
  live: string;
  killed: string;
  failed: string;
  inputTokens: string;
  cacheRead: string;
  cacheWrite: string;
  output: string;
  unknown: string;
  cost: string;
  wallClock: string;
  parallelSaved: string;
  hoverHint: string;
  runs: string;
  turns: string;
  tokens: string;
  cacheHit: string;
  duration: string;
  saved: string;
  chartAria: string;
}

export interface ActivityTrendChartProps {
  clock: ReturnType<typeof analyticsClock>;
  series: readonly AnalyticsSeriesPoint[];
  bucket: 'hour' | 'day' | 'week';
  metric: TrendMetric;
  locale: AnalyticsLocale;
  labels: ActivityTrendLabels;
}

interface BarLayer {
  key: string;
  label: string;
  color: string;
  value: number;
}

function layersForPoint(point: AnalyticsSeriesPoint, metric: TrendMetric, labels: ActivityTrendLabels): BarLayer[] {
  if (metric === 'runs') {
    return [
      { key: 'completed', label: labels.completed, color: 'var(--oct-an-c-success)', value: point.completed },
      { key: 'live', label: labels.live, color: 'var(--oct-an-c-primary)', value: point.liveRuns },
      { key: 'killed', label: labels.killed, color: 'var(--oct-an-c-warn)', value: point.killed },
      { key: 'failed', label: labels.failed, color: 'var(--oct-an-c-danger)', value: point.failed },
    ];
  }
  if (metric === 'cost') {
    return [{ key: 'cost', label: labels.cost, color: 'var(--oct-an-c-primary)', value: point.estimatedCostUsd ?? 0 }];
  }
  if (metric === 'tokens') {
    const { input, cachedRead, cachedWrite } = point.tokens;
    const { output, unclassified } = tokenSplit(point.tokens);
    return [
      { key: 'input', label: labels.inputTokens, color: 'var(--oct-an-c-primary)', value: input },
      { key: 'cachedRead', label: labels.cacheRead, color: 'var(--oct-an-c-cache)', value: cachedRead },
      { key: 'cachedWrite', label: labels.cacheWrite, color: 'var(--oct-an-c-warn)', value: cachedWrite },
      { key: 'output', label: labels.output, color: 'var(--oct-an-c-output)', value: output },
      { key: 'unknown', label: labels.unknown, color: 'var(--oct-an-c-muted)', value: unclassified },
    ];
  }
  const saved = Math.max(0, Math.min(point.totalDurationMs, point.parallelSavedMs));
  const base = Math.max(0, point.totalDurationMs - saved);
  return [
    { key: 'wall', label: labels.wallClock, color: 'var(--oct-an-c-primary)', value: base },
    { key: 'saved', label: labels.parallelSaved, color: 'var(--oct-an-c-cache)', value: saved },
  ];
}

function niceMax(rawMax: number, metric: TrendMetric): number {
  if (rawMax <= 0) return metric === 'duration' ? 60_000 : 4;
  if (metric === 'duration') {
    const steps = [
      10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
      1_800_000, 3_600_000, 7_200_000, 14_400_000, 28_800_000, 43_200_000, 86_400_000,
    ];
    for (const step of steps) {
      if (rawMax <= step) return step;
    }
    const hours = Math.ceil(rawMax / 3_600_000);
    return Math.ceil(hours / 6) * 6 * 3_600_000;
  }
  if (metric === 'runs' && rawMax <= 4) return 4;
  if (metric === 'runs' && rawMax <= 20) return Math.ceil(rawMax / 4) * 4;
  const exp = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const norm = rawMax / exp;
  if (metric === 'runs') {
    // 4-interval yTicks require multiples of 4 so every tick is an exact evenly spaced integer
    const ceilNorm = norm <= 1 ? 1
      : norm <= 1.2 ? 1.2
      : norm <= 1.6 ? 1.6
      : norm <= 2 ? 2
      : norm <= 2.4 ? 2.4
      : norm <= 3.2 ? 3.2
      : norm <= 4 ? 4
      : norm <= 6 ? 6
      : norm <= 8 ? 8
      : 10;
    return ceilNorm * exp;
  }
  const ceilNorm = norm <= 1 ? 1
    : norm <= 1.2 ? 1.2
    : norm <= 1.5 ? 1.5
    : norm <= 2 ? 2
    : norm <= 2.5 ? 2.5
    : norm <= 3 ? 3
    : norm <= 4 ? 4
    : norm <= 5 ? 5
    : norm <= 6 ? 6
    : norm <= 8 ? 8
    : 10;
  return ceilNorm * exp;
}

function roundedTopRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const radius = Math.min(r, w / 2, h);
  if (radius <= 0.2) {
    return `M${x},${y} h${w} v${h} h${-w} Z`;
  }
  return [
    `M${x},${y + h}`,
    `V${y + radius}`,
    `Q${x},${y} ${x + radius},${y}`,
    `H${x + w - radius}`,
    `Q${x + w},${y} ${x + w},${y + radius}`,
    `V${y + h}`,
    'Z',
  ].join(' ');
}

export function ActivityTrendChart({
  clock,
  series,
  bucket,
  metric,
  locale,
  labels,
}: ActivityTrendChartProps): React.ReactElement {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [width, setWidth] = React.useState(760);
  const [activeIndex, setActiveIndex] = React.useState<number | null>(null);

  React.useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 120) setWidth(next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  React.useEffect(() => {
    setActiveIndex(prev => (prev !== null && prev < series.length ? prev : null));
  }, [series.length]);

  const compact = width < 460;
  const svgHeight = compact ? 192 : 220;
  const padTop = 12;
  const padRight = 10;
  const padBottom = 26;
  const padLeft = compact ? 44 : 52;
  const plotW = Math.max(120, width - padLeft - padRight);
  const plotH = Math.max(80, svgHeight - padTop - padBottom);

  const computed = React.useMemo(() => {
    const rows = series.map(point => {
      const layers = layersForPoint(point, metric, labels);
      const total = layers.reduce((sum, item) => sum + item.value, 0);
      return { point, layers, total };
    });
    const maxVal = rows.reduce((best, row) => Math.max(best, row.total), 0);
    return { rows, yMax: niceMax(maxVal, metric) };
  }, [series, metric, labels]);

  const legendItems = computed.rows[0]?.layers.filter((_, index) =>
    metric !== 'tokens' || computed.rows.some(row => row.layers[index]!.value > 0)) ?? [];

  const formatYAxis = (val: number): string => {
    if (val <= 0) return '0';
    if (metric === 'tokens') return formatTokenCount(val);
    if (metric === 'cost') return formatCostUsd(val);
    if (metric === 'duration') return formatDurationCompact(val, locale);
    return formatCompactNumber(val);
  };

  const count = computed.rows.length;
  const slotW = count > 0 ? plotW / count : plotW;
  const barW = Math.max(0.5, Math.min(34, slotW * (count > 24 ? 0.68 : 0.56)));
  const maxXTicks = Math.max(3, Math.floor(plotW / (compact ? 56 : 66)));
  const xStep = count <= maxXTicks ? 1 : Math.ceil(count / maxXTicks);
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const activePoint = activeIndex !== null ? series[activeIndex] : undefined;

  return (
    <div className="oct-ds-stack" style={{ gap: 10 }}>
      <div className="oct-an-readout" aria-live="polite">
        {activePoint ? (
          <div className="oct-an-readout-active">
            <span className="oct-an-readout-time">
              {formatBucketLabel(activePoint, bucket, locale, true, clock)}
            </span>
            <span className="oct-an-readout-stat">
              {labels.runs}: <strong>{formatCompactNumber(activePoint.runs)}</strong>
              {activePoint.runs > 0 && (
                <span>
                  {' '}({activePoint.completed}/{activePoint.failed}/{activePoint.killed}
                  {activePoint.liveRuns > 0 ? `/${activePoint.liveRuns}` : ''})
                </span>
              )}
            </span>
            <span className="oct-an-readout-stat">
              {labels.turns}: <strong>{formatCompactNumber(activePoint.turns)}</strong>
            </span>
            <span className="oct-an-readout-stat">
              {labels.tokens}: <strong>{formatTokenCount(activePoint.tokens.total)}</strong>
              {activePoint.cacheHitRate !== null && (
                <span> · {labels.cacheHit} {formatPercent(activePoint.cacheHitRate, 0)}</span>
              )}
            </span>
            <span className="oct-an-readout-stat">
              {labels.cost}: <strong>{formatCostUsd(activePoint.estimatedCostUsd)}</strong>
              {activePoint.pricedRuns < activePoint.runs && ` (${activePoint.pricedRuns}/${activePoint.runs})`}
            </span>
            <span className="oct-an-readout-stat">
              {labels.duration}: <strong>{formatDurationCompact(activePoint.totalDurationMs, locale)}</strong>
              {activePoint.parallelSavedMs > 0 && (
                <span> · {labels.saved} {formatDurationCompact(activePoint.parallelSavedMs, locale)}</span>
              )}
            </span>
          </div>
        ) : (
          <>
            <span>{labels.hoverHint}</span>
            <div className="oct-an-stack-legend">
              {legendItems.map(item => (
                <span key={item.key} className="oct-an-legend-item">
                  <span className="oct-an-legend-swatch" style={{ background: item.color }} aria-hidden="true" />
                  <span>{item.label}</span>
                </span>
              ))}
            </div>
          </>
        )}
      </div>

      <div
        ref={containerRef}
        className="oct-an-chart-box"
        onMouseLeave={() => setActiveIndex(null)}
      >
        <svg
          className="oct-an-chart-svg"
          viewBox={`0 0 ${width} ${svgHeight}`}
          width={width}
          height={svgHeight}
          role="img"
          aria-label={labels.chartAria}
        >
          {/* Horizontal gridlines and Y-axis ticks */}
          {yTicks.map(ratio => {
            const val = computed.yMax * ratio;
            const y = Number((padTop + plotH * (1 - ratio)).toFixed(2));
            return (
              <g key={ratio}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={width - padRight}
                  y2={y}
                  stroke="var(--oct-an-c-grid)"
                  strokeWidth={ratio === 0 ? 1 : 0.85}
                  strokeDasharray={ratio === 0 ? undefined : '3 4'}
                />
                <text
                  x={padLeft - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fontSize="11"
                  fill="var(--oct-text-muted)"
                >
                  {formatYAxis(val)}
                </text>
              </g>
            );
          })}

          {/* Columns */}
          {computed.rows.map((row, idx) => {
            const slotX = padLeft + idx * slotW;
            const centerX = slotX + slotW / 2;
            const barX = Number((centerX - barW / 2).toFixed(2));
            const isActive = activeIndex === idx;
            const nonZeroLayers = row.layers.filter(layer => layer.value > 0);
            let cursorY = padTop + plotH;

            const bucketSummary = [
              formatBucketLabel(row.point, bucket, locale, true, clock),
              `${labels.runs} ${row.point.runs}`,
              `${labels.tokens} ${formatTokenCount(row.point.tokens.total)}`,
              `${labels.cost} ${formatCostUsd(row.point.estimatedCostUsd)} (${row.point.pricedRuns}/${row.point.runs})`,
              `${labels.duration} ${formatDurationCompact(row.point.totalDurationMs, locale)}`,
            ].join(' · ');

            return (
              <g key={row.point.start}>
                {isActive && (
                  <rect
                    x={Number(slotX.toFixed(2))}
                    y={padTop}
                    width={Number(slotW.toFixed(2))}
                    height={plotH}
                    rx="4"
                    fill="var(--oct-accent-soft)"
                  />
                )}

                {nonZeroLayers.map((layer, layerIdx) => {
                  const rawH = (layer.value / computed.yMax) * plotH;
                  const segH = Math.max(1.5, rawH);
                  const segY = Math.max(padTop, cursorY - segH);
                  const actualH = Math.max(0, cursorY - segY);
                  cursorY = segY;
                  const isTop = layerIdx === nonZeroLayers.length - 1;
                  return isTop ? (
                    <path
                      key={layer.key}
                      d={roundedTopRectPath(barX, Number(segY.toFixed(2)), Number(barW.toFixed(2)), Number(actualH.toFixed(2)), 3)}
                      fill={layer.color}
                      opacity={activeIndex === null || isActive ? 0.94 : 0.56}
                    />
                  ) : (
                    <rect
                      key={layer.key}
                      x={barX}
                      y={Number(segY.toFixed(2))}
                      width={Number(barW.toFixed(2))}
                      height={Number(actualH.toFixed(2))}
                      fill={layer.color}
                      opacity={activeIndex === null || isActive ? 0.94 : 0.56}
                    />
                  );
                })}

                {/* Interactive hit target */}
                <rect
                  className="oct-an-chart-hit"
                  x={Number(slotX.toFixed(2))}
                  y={padTop}
                  width={Number(Math.max(slotW, 6).toFixed(2))}
                  height={plotH}
                  fill="transparent"
                  tabIndex={0}
                  role="button"
                  aria-label={bucketSummary}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onFocus={() => setActiveIndex(idx)}
                  onBlur={() => setActiveIndex(prev => (prev === idx ? null : prev))}
                  onClick={() => setActiveIndex(prev => (prev === idx ? null : idx))}
                />
              </g>
            );
          })}

          {/* X-axis ticks */}
          {computed.rows.map((row, idx) => {
            const isLast = idx === count - 1;
            const show = idx % xStep === 0 || (isLast && (count - 1) % xStep >= Math.ceil(xStep / 2));
            if (!show) return null;
            const cx = Number((padLeft + idx * slotW + slotW / 2).toFixed(2));
            const anchor = idx === 0 ? 'start' : isLast ? 'end' : 'middle';
            const textX = idx === 0 ? Math.max(padLeft, cx - barW / 2) : isLast ? Math.min(width - padRight, cx + barW / 2) : cx;
            return (
              <text
                key={`x-${row.point.start}`}
                x={textX}
                y={svgHeight - 6}
                textAnchor={anchor}
                fontSize="11"
                fill={activeIndex === idx ? 'var(--oct-text)' : 'var(--oct-text-muted)'}
                fontWeight={activeIndex === idx ? 600 : 400}
              >
                {formatBucketLabel(row.point, bucket, locale, false, clock)}
              </text>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
