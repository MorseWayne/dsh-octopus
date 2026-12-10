import { scenarioGroup, type RouteEndpoint } from './scenario-routing.ts';

export const BENCHMARK_PATH = 'api/octopus/benchmarks';
export const suites = ['terminal', 'frontier'] as const;
export type Suite = typeof suites[number];
export const suiteNames = {terminal:'Terminal-Bench 4.1.0', frontier:'FrontierCode 2.0 · main'};
export interface Measurement {
  suite: Suite;
  agent: string;
  agentVersion?: string | undefined;
  model: string;
  effort: string;
  score: number; // percentage points
  samples: number;
  ci?: number | undefined;
  cost?: number | undefined; // USD: total for Terminal, per task for Frontier
  correct?: number | undefined;
  tokens?: number | undefined;
  date?: string | undefined;
  url: string;
}
export interface SourceSnapshot { rows: Measurement[]; fetchedAt?: string; revision?: string; skipped?: number; error?: string }
export type BenchmarkSnapshot = Record<Suite,SourceSnapshot>;

export function workloadSuite(category:string, workload: string): Suite | undefined {
  const group = scenarioGroup(category)?.id;
  if (workload === 'terminal' && (group === 'debugging-qa' || group === 'engineering')) return 'terminal';
  if (workload === 'repository-code' && group === 'engineering') return 'frontier';
}

export function exactMeasurement(rows: readonly Measurement[], suite: Suite, endpoint: RouteEndpoint, effort?: string) {
  if (endpoint.channel !== 'local' || !effort || effort==='unspecified') return undefined;
  // Only the two known CLI identities map to local executors. Other harnesses are display-only.
  if (endpoint.agent !== 'codex' && endpoint.agent !== 'agy') return undefined;
  const matches = rows.filter(r => r.suite === suite && r.agent === endpoint.agent && r.model === endpoint.model && r.effort === effort);
  // Use the latest dated submission. Conflicting submissions on the same date are ambiguous.
  matches.sort((a,b) => (b.date ?? '').localeCompare(a.date ?? ''));
  if (matches.length > 1 && matches[0]?.date === matches[1]?.date) return undefined;
  return matches[0];
}

export interface BenchmarkCandidate {endpoint: RouteEndpoint; effort?: string | undefined}
export type BenchmarkCoverage = {suite:Suite; matched:number; eligible:number};
export function benchmarkOrder<T extends BenchmarkCandidate>(preset: readonly T[], rows: readonly Measurement[], category:string, workload: string) {
  const suite = workloadSuite(category,workload);
  const ordered = [...preset];
  if (!suite) return {ordered, basis:'uncovered' as const};
  const coverage:BenchmarkCoverage = {suite,matched:0,eligible:ordered.length};
  if (!rows.some(r=>r.suite===suite)) return {ordered, coverage, basis:'no-data' as const};
  // Gather every eligible exact match. A missing measurement is neither a score nor a stop signal.
  const measured = [];
  for (const item of ordered) {
    const row = exactMeasurement(rows, suite, item.endpoint, item.effort);
    if (row) measured.push({item,row});
  }
  coverage.matched = measured.length;
  const byScore = measured.sort((a,b) => b.row.score-a.row.score);
  const best = byScore[0];
  if (!best || byScore.length < 2) return {ordered,coverage,basis:'insufficient' as const};
  const comparison = suiteNames[suite]+' · '+byScore.slice(0,2).map(({row}) =>
    `${row.agent}/${row.model} (${row.effort}) ${row.score.toFixed(1)}%${row.ci === undefined ? '' : ' ±'+row.ci+' pp'}`).join(' / ');
  if (!byScore.slice(1).every(({row}) =>
    best.row.score-row.score > Math.max(2,(best.row.ci ?? 0)+(row.ci ?? 0)))) return {ordered,coverage,basis:'close' as const,reason:comparison};
  // Promote only the clear winner among measured candidates. Everyone else keeps preset order.
  ordered.splice(ordered.indexOf(best.item),1);
  ordered.unshift(best.item);
  return {ordered,coverage,basis:'benchmark' as const,reason:comparison};
}

export type SelectionBasis = ReturnType<typeof benchmarkOrder>['basis'] | 'dsh' | 'configured' | 'preset';
export const basisCopy:Record<SelectionBasis, {en:string; zh:string}> = {
  uncovered:{en:'Scenario preset · these suites do not cover this category and workload',zh:'场景预设 · 两项评测均未覆盖此类别与工作类型'},
  'no-data':{en:'Scenario preset · no matching suite data loaded',zh:'场景预设 · 尚无对应评测数据'},
  insufficient:{en:'Scenario preset · fewer than two comparable eligible combinations',zh:'场景预设 · 可直接比较的就绪组合不足两组'},
  close:{en:'Scenario preset · score gap is within the comparison margin',zh:'场景预设 · 分差不足以区分候选'},
  benchmark:{en:'Comparable benchmark results',zh:'匹配组合的可比成绩'},
  dsh:{en:'Authorized DSH scenario preset · CLI scores apply only to their tested agent',zh:'已授权的 DSH 场景预设 · CLI 成绩仅适用于被测代理'},
  configured:{en:'Configured preference',zh:'已配置的偏好'},
  preset:{en:'Scenario preset order',zh:'沿用场景预设顺序'},
};
