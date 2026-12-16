// The index and the physical read-only snapshot use the same admission check. No query
// argument is ever resolved as a path, opened or passed to another process.
import { safeSlice } from '../../core/local-agent-runs.ts';

type Fields = Record<string, unknown>;
export const querySchema = { type: 'string', minLength: 1, maxLength: 160 };
const offsetSchema = { type: 'integer', minimum: 0, maximum: 30000 };
export function schema(name: string, description: string, properties: Fields, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

export function validate(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid shared context request');
}

export function numberArg(value: unknown, fallback: number, max: number, min = 0) {
  if (value === undefined) return fallback;
  validate(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}

export function queryArg(value: unknown) {
  validate(typeof value === 'string' && value.trim() && value.length <= 160 && !/[\p{Cc}\p{Cs}]/u.test(value));
  return value.trim();
}

// Include common TS and Python type annotations on credential assignments.
const credentialLiteral = /\b[\w$-]{0,128}(?:password|secret|token|api[_-]?key|authorization)["'`]?\s*(?::\s*(?:string|str)\s*=|[:=])\s*(?:[bruf]{0,2}(?:'''|""")|`(?!`)|"(?!")|'(?!')|process\.env\.[\w$]+\s*(?:\|\||\?\?))/i;
const credentialAssignment = /\b(?:password|api[_-]?key|access[_-]?token|secret|authorization)["']?\s*(:\s*(?:string|str)\s*=|[:=])\s*/gi;

export function safeText(text: string, sourcePath?: string) {
  if (/[\p{Cs}\uFFFD\x00-\x08\x0B\x0C\x0E-\x1F]/u.test(text) || credentialLiteral.test(text) ||
      /(?:-----BEGIN [^-]*PRIVATE KEY|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|AKIA[A-Z0-9]{16}|Bearer\s+[\w./+~-]{8,}))/i.test(text)) return false;
  const script = sourcePath === undefined || /\.[cm]?[jt]sx?$/i.test(sourcePath);
  for (const match of text.matchAll(credentialAssignment)) {
    const value = text.slice(match.index + match[0].length);
    // A newline alone does not terminate an expression. Require a delimiter
    // or end of input so a continuation cannot hide a literal fallback.
    if (script && /^process\.env\.[A-Za-z_$][\w$]*(?:[ \t]*[;,}]|\s*$)/.test(value)) continue;
    if (match[1] === ':') {
      if ((script || /\.py$/i.test(sourcePath ?? '')) && /^(?:string|str)[ \t]*(?:[;,}\r\n]|$)/.test(value)) continue;
      // A closing parenthesis or union alone is not evidence of a declaration.
      if (script) {
        const prefix = text.slice(Math.max(0, match.index - 160), match.index);
        if (/\bfunction\s+[\w$]+\s*\(\s*$/.test(prefix) && /^string\s*\)\s*\{/.test(value)) continue;
        if (/\binterface\s+[\w$]+\s*\{\s*$/.test(prefix) && /^string\s*\|\s*null\s*[;}]/.test(value)) continue;
      }
    }
    if (/^["']?[^\s"'{}]{4,}/.test(value)) return false;
  }
  return true;
}

export const workspaceTools = [
  schema('workspace_list', 'Discover projected source and repository document paths. Optional literal path filter and offset.',
    { query: querySchema, offset: offsetSchema }),
  schema('workspace_search', 'Find a literal in projected code or documents. Returns paths, line numbers and excerpts.',
    { query: querySchema, offset: offsetSchema }, ['query']),
  schema('workspace_excerpt', 'Read a short excerpt of a projected path returned by list or search. Lines start at 1.',
    { path: { type: 'string', maxLength: 320 }, line: { type: 'integer', minimum: 1 }, count: { type: 'integer', minimum: 1, maximum: 40 } }, ['path']),
];

// The native read-only worker already has `read`. Its private index must not
// implicitly grant shared context, arbitrary DSH tools, or a command runner.
export const projectionTools = workspaceTools.filter(t => t.name === 'workspace_list' || t.name === 'workspace_search');
export const projectionToolNames = projectionTools.map(t => 'octopus_' + t.name);

export const shellToolName = 'octopus_workspace_shell';

export function projectedText(path: string, data: Buffer) {
  if (path.length > 320 || /[\\\p{Cc}\p{Cs}\uFFFD]/u.test(path) || !safeText(path) ||
      /(?:^|\/)(?:\.|credentials?(?:\b|_)|secrets?(?:\b|_)|private[-_]key(?:\b|_)|id_(?:rsa|ed25519)(?:\b|_)|(?:access[-_]|refresh[-_])?tokens?(?:\b|_))/i.test(path)) return;
  const text = data.toString('utf8');
  if (!safeText(text, path) || /\bgithub_pat_[\w-]{12,}/i.test(text)) return;
  return text;
}

export function contextProjection() {
  const files = new Map<string, string>();
  const discovered = new Set<string>();
  const add = (path: string, data: Buffer) => {
    const text = projectedText(path, data);
    if (text !== undefined) files.set(path, text);
  };

  function query(name: string, args: Fields, remember: (text: string) => void) {
    if (name === 'workspace_excerpt') {
      validate(typeof args.path === 'string' && discovered.has(args.path));
      const start = numberArg(args.line, 1, 1048577, 1);
      const count = numberArg(args.count, 20, 40, 1);
      const lines = files.get(args.path)!.split(/\r?\n/);
      const text = safeSlice(lines.slice(start - 1, start - 1 + count).join('\n'), 3800);
      remember(text);
      return JSON.stringify({ path: args.path, line: start, text, totalLines: lines.length,
        truncated: text.length === 3800 || start + count <= lines.length });
    }
    const list = name === 'workspace_list';
    validate(list || name === 'workspace_search');
    const needle = list && args.query === undefined ? '' : queryArg(args.query).toLowerCase();
    const offset = numberArg(args.offset, 0, 30000);
    const items = [];
    let skipped = 0;
    for (const [path, text] of files) {
      if (list ? !path.toLowerCase().includes(needle) : !text.toLowerCase().includes(needle)) continue;
      if (skipped++ < offset) continue;
      if (items.length >= 10) return JSON.stringify({ items, nextOffset: offset + items.length });
      discovered.add(path);
      if (list) items.push({ path });
      else {
        const lines = text.split(/\r?\n/);
        const index = lines.findIndex(line => line.toLowerCase().includes(needle));
        const line = lines[index]!;
        const excerpt = safeSlice(line.slice(Math.max(0, line.toLowerCase().indexOf(needle) - 64)), 240);
        remember(excerpt);
        items.push({ path, line: index + 1, excerpt });
      }
    }
    return JSON.stringify({ items });
  }
  return { add, query, clear: () => { files.clear(); discovered.clear(); } };
}
