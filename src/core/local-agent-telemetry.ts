/** Octopus-only counters. No bucket includes another, including reasoning. */
export interface LocalAgentTokens {
  input?: number;
  cachedRead?: number;
  cachedWrite?: number;
  output?: number;
  reasoning?: number;
  total?: number;
}

export interface LocalAgentTurnTelemetry extends LocalAgentTokens {
  turn: number;
  precision: 'reported' | 'partial';
  contextTokens?: number;
  contextWindow?: number;
  estimatedBudget?: number;
  contextPrecision?: 'reported' | 'estimated';
}

export interface LocalAgentRunTelemetry {
  cumulative: LocalAgentTokens;
  precision: 'reported' | 'partial';
  latest?: LocalAgentTurnTelemetry;
}

export function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A usage notification replaces this turn's counters. ACP occupancy notifications
 * are independent samples and can arrive before the terminal usage response. */
export function turnTelemetry(agent: string | undefined, turn: number, usage: Record<string, unknown>,
  previous?: LocalAgentTurnTelemetry): LocalAgentTurnTelemetry | undefined {
  const read = (...keys: string[]) => {
    for (const key of keys) {
      const n = tokenCount(usage[key]);
      if (n !== undefined) return n;
    }
  };
  const codex = agent === 'codex';
  const input = read('input_tokens', 'inputTokens');
  const cached = codex ? read('cached_input_tokens', 'cachedInputTokens') : read('cachedReadTokens', 'cached_read_tokens');
  const write = read('cachedWriteTokens', 'cached_write_tokens');
  const output = read('output_tokens', 'outputTokens');
  const reasoning = read('reasoning_output_tokens', 'reasoningOutputTokens', 'thoughtTokens', 'thought_tokens');
  const total = read('total_tokens', 'totalTokens');
  const measured = read('contextTokens');
  const window = read('contextWindow', 'modelContextWindow', 'model_context_window');
  const hasCounters = [input, output, cached, write, reasoning, total].some(value => value !== undefined);
  if (!hasCounters && measured === undefined && !window) return previous;
  const sample: LocalAgentTurnTelemetry = { turn, precision: 'partial' };
  // Codex includes cache hits in input. AGY reports uncached input. For
  // other ACP dialects use the total to distinguish the two conventions.
  const cache = (cached ?? 0) + (write ?? 0);
  const generic = !codex && agent !== 'agy';
  const combined = input !== undefined && output !== undefined ? tokenCount(input + output) : undefined;
  const inclusive = codex || (generic && combined !== undefined && combined === total && cache > 0);
  const invalidCache = inclusive && input !== undefined && cache > input;
  const ambiguousCache = generic && cache > 0 && (total === undefined || combined === undefined ||
    (total !== combined && total !== combined + cache && total !== combined + cache + (reasoning ?? 0)));
  if (cached !== undefined && !invalidCache) sample.cachedRead = cached;
  if (write !== undefined && !invalidCache) sample.cachedWrite = write;
  if (input !== undefined && !invalidCache && !ambiguousCache && (!codex || cached !== undefined)) {
    sample.input = inclusive ? input - cache : input;
  }
  const prompt = input === undefined || ambiguousCache ? undefined : inclusive ? input : tokenCount(input + cache);
  const aggregate = prompt !== undefined && output !== undefined ? tokenCount(prompt + output) : undefined;
  // Codex and AGY include thoughts in output. Accept a separate ACP bucket
  // only when confirmed by the total, never count thoughts twice.
  const separate = !codex && aggregate !== undefined && reasoning !== undefined && total === aggregate + reasoning;
  const ambiguousOutput = generic && !!reasoning && !separate && (aggregate === undefined || aggregate !== total);
  const invalidReasoning = !separate && reasoning !== undefined && output !== undefined && reasoning > output;
  if (reasoning !== undefined && !invalidReasoning) sample.reasoning = reasoning;
  if (output !== undefined && !invalidReasoning && !ambiguousOutput) {
    sample.output = separate ? output : output - (reasoning ?? 0);
  }
  const known = (sample.input ?? 0) + (sample.cachedRead ?? 0) + (sample.cachedWrite ?? 0) +
    (sample.output ?? 0) + (sample.reasoning ?? 0);
  if (total !== undefined && total >= known) sample.total = total;
  else if (aggregate !== undefined && !invalidCache && !invalidReasoning && !ambiguousOutput) sample.total = aggregate;
  if (sample.input !== undefined && sample.output !== undefined && sample.total === known &&
      (total === undefined || total === known)) sample.precision = 'reported';

  const reported = measured ?? (previous?.contextPrecision === 'reported' ? previous.contextTokens : undefined);
  if (reported !== undefined || prompt !== undefined) {
    sample.contextTokens = reported ?? prompt!;
    sample.contextPrecision = reported !== undefined ? 'reported' : 'estimated';
  }
  const size = window || previous?.contextWindow;
  if (size) sample.contextWindow = size;
  const next = !hasCounters && previous ? { ...previous, ...sample, precision: previous.precision } : sample;
  const budget = window ? read('estimatedBudget') : previous?.estimatedBudget;
  if (agent === 'agy' && budget && size && budget < size) next.estimatedBudget = budget;
  else delete next.estimatedBudget;
  return next;
}

/** The baseline is frozen when admitting a turn. Repeated live samples and
 * the terminal receipt therefore cannot charge the same turn twice. */
export function runTelemetry(prior: LocalAgentRunTelemetry | undefined, turn: number,
  latest?: LocalAgentTurnTelemetry): LocalAgentRunTelemetry | undefined {
  if (!latest && !prior) return;
  const cumulative = { ...prior?.cumulative };
  for (const key of ['input', 'cachedRead', 'cachedWrite', 'output', 'reasoning', 'total'] as const) {
    const value = latest?.[key];
    if (value === undefined) continue;
    const sum = tokenCount((cumulative[key] ?? 0) + value);
    if (sum !== undefined) cumulative[key] = sum;
    else delete cumulative[key];
  }
  const complete = latest?.precision === 'reported' && (turn === 1 || prior?.precision === 'reported') &&
    cumulative.total !== undefined;
  return { cumulative, precision: complete ? 'reported' : 'partial', ...(latest && { latest }) };
}
