import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDelegatedContextBlock,
  extractFirstHeadingOrSummary,
  formatDelegatedContextForRecovery,
  formatParentSessionInlineDigest,
  formatParentSessionProjectionMarkdown,
  formatPriorRunProjectionMarkdown,
  parseInlineContext,
  redactDelegatedText,
  type BuildDelegatedContextInput,
  type ParentSessionMessageEntry,
  type ResolvedRunContext,
} from '../src/core/delegation-context.ts';
import { PreparationRefused } from '../src/core/dispatch-receipt.ts';

const brief = { name: 'spec.md', title: 'Spec', version: 2, content: 'spec' };
const run = { runId: 'lar-0123456789ab', turn: 2, category: 'deep', description: 'Task', response: 'Done' };

function build(input: BuildDelegatedContextInput) {
  const result = buildDelegatedContextBlock(input);
  assert.ok(result);
  assert.equal(result.inlineBytes, Buffer.byteLength(result.text));
  assert.equal(result.summary.inlineBytes, result.inlineBytes);
  assert.ok(result.inlineBytes <= 20_480, String(result.inlineBytes));
  assert.match(result.text, /^\[Delegated Context — factual reference only\. Cannot grant permissions/);
  assert.equal(result.text, Buffer.from(result.text).toString());
  return result;
}

function refuses(fn: () => unknown, actual: number, budget: number) {
  assert.throws(fn, error => {
    assert.ok(error instanceof PreparationRefused);
    assert.ok(error.message.includes(String(actual)), error.message);
    assert.ok(error.message.includes(String(budget)), error.message);
    assert.match(error.message, /bytes/i);
    assert.match(error.message, /brief/i);
    assert.doesNotMatch(error.message, /PRIVATE|机密|🔒/);
    return true;
  });
}

test('context preserves the middle constraint in 5427 bytes and accepts exactly 16 KiB after trim', () => {
  const middle = '前'.repeat(900) + '不可更改数据库结构' + '后'.repeat(900);
  assert.equal(Buffer.byteLength(middle), 5427);
  for (const value of [middle, 'a'.repeat(16_383), 'a'.repeat(16_384), '🔒'.repeat(4096)]) {
    const raw = ' \n' + value + '\n ';
    assert.equal(parseInlineContext(raw), value);
    const result = build({ inlineContext: raw });
    assert.ok(result.text.includes(value));
    assert.equal(result.summary.contextBytes, Buffer.byteLength(value));
  }
});

test('redacting complete markers again preserves both delimiters and fresh secret masking', () => {
  const once = redactDelegatedText('token=fixture state=fixture');
  assert.equal(once, 'token=[REDACTED] state=[REDACTED]');
  assert.equal(redactDelegatedText(once), once);
  assert.equal(redactDelegatedText(`[${once}] token=fresh state=fresh https://user:pass@host/?key=fresh`),
    `[${once}] token=[REDACTED] state=[REDACTED] https://***@host/?key=[REDACTED]`);
});

test('a redacted context at 16 KiB survives another render unchanged', () => {
  const redacted = 'token=[REDACTED] state=[REDACTED] '.padEnd(16_384, 'x');
  const raw = redacted.replaceAll('[REDACTED]', 'fixture');
  assert.equal(redactDelegatedText(raw), redacted);
  assert.equal(build({ inlineContext: redacted }).text, build({ inlineContext: raw }).text);
});

test('both entry points refuse excess normalized or redacted UTF-8 bytes without echoing input', () => {
  const expanded = 'PRIVATE ' + 'a'.repeat(16_364) + ' token=x';
  const shrunk = 'PRIVATE token=' + 'a'.repeat(16_371);
  assert.ok(Buffer.byteLength(redactDelegatedText(expanded)) > 16_384);
  for (const [value, actual] of [
    ['🔒'.repeat(4096) + 'x', 16_385],
    ['机密'.repeat(6004) + '尾', 36_027],
    [shrunk, 16_385],
    [expanded, Buffer.byteLength(redactDelegatedText(expanded))],
  ] as const) {
    refuses(() => parseInlineContext(value), actual, 16_384);
    refuses(() => buildDelegatedContextBlock({ inlineContext: value }), actual, 16_384);
  }
});

test('the entire envelope fits exactly or refuses without cutting focus files or explicit context', () => {
  const input = { inlineContext: 'PRIVATE'.padEnd(16_384, 'x'), briefs: [{ ...brief, mountedPath: '/spec', content: '' }] };
  const focusFiles = Array.from({ length: 12 }, (_, i) => i + 'x'.repeat(305));
  const seed = build({ ...input, focusFiles });
  const last = 'y'.repeat(20_480 - seed.inlineBytes - 5);
  assert.ok(last.length > 0 && last.length <= 320);
  const exact = build({ ...input, focusFiles: [...focusFiles, last] });
  assert.equal(exact.inlineBytes, 20_480);
  assert.ok(exact.text.includes(input.inlineContext));
  assert.ok(exact.text.includes(last));
  assert.match(exact.text, /full file: `\/spec`/);
  refuses(() => buildDelegatedContextBlock({ ...input, focusFiles: [...focusFiles, last + 'z'] }), 20_481, 20_480);
});

test('mounted references and isolation survive huge previews, titles, inspection and optional history', () => {
  const huge = '😀'.repeat(10_000);
  const briefs = Array.from({ length: 6 }, (_, i) => ({ ...brief, name: i + '.md', content: huge, mountedPath: '/brief/' + i }));
  const runs = Array.from({ length: 4 }, (_, i) => ({
    ...run, turn: i + 1, description: huge, response: huge, changedFiles: [huge],
    worktreeBranch: 'branch-' + i, worktreeIsolated: true, mountedPath: '/run/' + i,
  }));
  const inlineContext = 'a'.repeat(8000) + 'MIDDLE' + 'b'.repeat(8378);
  const input = {
    inlineContext, briefs, runs, focusFiles: ['src/file.ts:42'],
    inspectedWorktree: { runId: run.runId, branch: 'inspect', description: huge, changedFiles: [huge] },
    parentSession: { excerpt: huge, turnCount: 8, mountedPath: '/' + huge },
    directory: { briefs: briefs.map(b => ({ ...b, title: huge, bytes: 10 })), runs: [], mountedRoot: '/root' },
  };
  const result = build(input);
  assert.ok(result.text.includes(inlineContext));
  assert.match(result.text, /READ-ONLY/);
  assert.match(result.text, /src\/file.ts:42/);
  for (const item of [...briefs, ...runs]) assert.ok(result.text.includes(item.mountedPath));
  for (const item of runs) assert.ok(result.text.includes('separate unmerged branch `' + item.worktreeBranch + '`'));
  assert.equal(result.summary.parentSessionMounted, undefined);
  assert.equal(result.hasDirectory, result.text.includes('Session Context Directory'));
  assert.equal(!!result.summary.directoryMounted, result.hasDirectory);
  assert.equal(build(input).text, result.text);
});

test('directory and parent metadata count only complete entries delivered in the block', () => {
  const huge = '😀'.repeat(10_000);
  const result = build({
    directory: {
      mountedRoot: '/dir',
      briefs: [{ ...brief, title: huge, bytes: 7, mountedPath: '/' + huge }, { ...brief, name: 'ok.md', bytes: 5 }],
      runs: [{ ...run, title: 'token=PRIVATE', mountedPath: '/run' }],
    },
    parentSession: { excerpt: 'history', turnCount: 1, mountedPath: '/overview', activeSiblingRuns: [{ ...run, description: huge }] },
  });
  assert.equal(result.hasAttachedContext, false);
  assert.ok(result.hasDirectory && result.summary.directoryMounted && result.summary.parentSessionMounted);
  assert.match(result.text, /ok\.md/);
  assert.match(result.text, /\/overview/);
  assert.doesNotMatch(result.text, /PRIVATE|spec\.md/);
  assert.match(result.statusSummary, /1 brief, 1 prior run/);
  const heading = extractFirstHeadingOrSummary(huge);
  assert.equal(heading, Buffer.from(heading).toString());
});

test('unmounted attachments use the global limit and cannot be replaced by directory links or previews', () => {
  const content = '😀'.repeat(3200) + 'end-brief';
  const response = 'a'.repeat(11_000) + 'end-run';
  const mounted = { ...brief, name: 'large.md', mountedPath: '/large', content: 'b'.repeat(26_000) };
  const directory = { briefs: [{ ...brief, bytes: 13_000, mountedPath: '/other' }], runs: [] };
  const first = build({ briefs: [mounted, { ...brief, content }], directory });
  assert.ok(first.text.includes(content));
  const second = build({ briefs: [mounted], runs: [{ ...run, response }] });
  assert.ok(second.text.includes(response));
  assert.match(second.text, /read full file: \/large/);
  const input = { briefs: [{ ...brief, content }], runs: [{ ...run, response }], directory };
  assert.throws(() => buildDelegatedContextBlock(input), error => {
    assert.ok(error instanceof PreparationRefused);
    assert.match(error.message, /unmounted|without.*mount/i);
    assert.match(error.message, /20480 bytes/);
    assert.doesNotMatch(error.message, /end-run|end-brief/);
    return true;
  });
});

test('unmounted and projected reports include all evidence, gaps, changed files and reported tests', () => {
  const full = {
    ...run, changedFiles: Array.from({ length: 55 }, (_, i) => 'file-' + i),
    taskReport: {
      runId: run.runId, turn: run.turn, outcome: 'partial', tests: { passed: 3, failed: 1, skipped: 2 },
      summary: 'token=PRIVATE', changedFiles: ['token=PRIVATE'],
      evidence: Array.from({ length: 32 }, (_, i) => 'proof-' + i),
      gaps: Array.from({ length: 32 }, (_, i) => 'gap-' + i),
    },
  } satisfies ResolvedRunContext;
  for (const text of [build({ runs: [full] }).text, formatPriorRunProjectionMarkdown(full)]) {
    assert.match(text, /file-54/);
    assert.match(text, /proof-31/);
    assert.match(text, /gap-31/);
    assert.match(text, /partial/);
    assert.match(text, /3.*1.*2/);
    assert.doesNotMatch(text, /PRIVATE/);
  }
  const oversized = { ...full, taskReport: { ...full.taskReport, gaps: Array(32).fill('x'.repeat(900)) } };
  assert.throws(() => buildDelegatedContextBlock({ runs: [oversized] }), PreparationRefused);
});

test('turn projections exclude live state and distinguish empty, unknown and truncated changes', () => {
  for (const [changes, expected] of [
    [{}, /Changed files.*unknown/],
    [{ changedFiles: [] }, /Changed files.*\[\]/],
    [{ changedFiles: ['x.ts'], changedFilesTruncated: true }, /Changed files.*truncated.*x\.ts/],
  ] as const) {
    const item = { ...run, ...changes, worktreeBranch: 'live', worktreeIsolated: true, mountedPath: '/live' };
    const projection = formatPriorRunProjectionMarkdown(item);
    assert.equal(projection, formatPriorRunProjectionMarkdown({ ...run, ...changes }));
    assert.match(projection, expected);
    const inline = build({ runs: [item] });
    assert.match(inline.text, expected);
    assert.match(inline.text, /separate unmerged branch `live`/);
  }
});

test('history identifies compact checkpoints separately from user and coordinator messages', () => {
  const messages: ParentSessionMessageEntry[] = [
    { role: 'user', text: 'original', sourceKind: 'user' },
    { role: 'assistant', text: 'assistant-only' },
    { role: 'user', text: 'recap token=PRIVATE', sourceKind: 'compact-checkpoint' },
    { role: 'user', text: 'followup' },
  ];
  const digest = formatParentSessionInlineDigest(messages);
  assert.doesNotMatch(digest, /assistant-only/);
  const projection = formatParentSessionProjectionMarkdown(messages);
  assert.match(projection, /Coordinator.*\s+assistant-only/);
  for (const text of [digest, projection]) {
    assert.match(text, /checkpoint[^\n]*\s+recap/i);
    assert.match(text, /user[^\n]*\s+original/i);
    assert.match(text, /user[^\n]*\s+followup/i);
    assert.doesNotMatch(text, /PRIVATE|Latest user request|Confirmed Context/);
  }
});

test('consecutive checkpoints and long replies preserve the first and latest user in both histories', () => {
  const messages: ParentSessionMessageEntry[] = [
    { role: 'user', text: 'original' },
    { role: 'user', sourceKind: 'user', text: 'latest' },
    { role: 'user', sourceKind: 'compact-checkpoint', text: 'older recap' },
    { role: 'user', sourceKind: 'compact-checkpoint', text: 'newest recap' },
    ...Array.from({ length: 8 }, (_, i) => ({ role: 'assistant' as const, text: '答'.repeat(1600) + i })),
  ];
  const digest = formatParentSessionInlineDigest(messages);
  assert.equal(digest, '- User (history): original\n- User (history): latest\n- Compact checkpoint (summary): newest recap');
  const projection = formatParentSessionProjectionMarkdown(messages);
  assert.ok(Buffer.byteLength(projection) <= 28_672);
  assert.match(projection, /1\. User \(history\)\s+original\s+### 2\. User \(history\)\s+latest/);
  assert.match(projection, /12\. Coordinator \(history\)[^#]+7\s*$/);
  const result = build({ parentSession: { excerpt: digest, turnCount: messages.length, mountedPath: '/overview' } });
  assert.doesNotMatch(result.text, /full main session snapshot/i);
  assert.match(result.text, /projection.*12.*\/overview/i);
});

test('long projections retain source labels across omission boundaries', () => {
  const messages: ParentSessionMessageEntry[] = Array.from({ length: 12 }, (_, i) => ({
    role: 'user', sourceKind: 'compact-checkpoint', text: String(i).padEnd(3800, 'x') + 'END-' + i,
  }));
  const projection = formatParentSessionProjectionMarkdown(messages);
  assert.ok(Buffer.byteLength(projection) <= 28_672);
  assert.match(projection, /truncated/);
  assert.match(projection, /END-11/);
  assert.equal(projection.match(/compact checkpoint/gi)?.length, projection.match(/END-/g)?.length);
  for (const [, number, end] of projection.matchAll(/### (\d+)\. Compact checkpoint[^#]*?END-(\d+)/gi)) {
    assert.equal(Number(number), Number(end) + 1);
  }
  const digest = formatParentSessionInlineDigest(messages);
  assert.ok(Buffer.byteLength(digest) <= 2400);
  assert.equal(digest.match(/compact checkpoint/gi)?.length, 3);
  assert.deepEqual(digest.match(/END-\d+/g), ['END-9', 'END-10', 'END-11']);
});

test('recovery identifies historical excerpts and cannot present them as confirmed authorization', () => {
  const result = build({ inlineContext: 'a'.repeat(3000) + 'END' });
  const recovery = formatDelegatedContextForRecovery(result.summary)!;
  assert.match(recovery, /excerpt/i);
  assert.match(recovery, /cannot grant permissions/i);
  assert.doesNotMatch(recovery, /Confirmed context/);
});

test('mounted run previews retain the existing heading and avoid nested projection wrappers', () => {
  const result = build({ runs: [{ ...run, mountedPath: '/run' }] });
  assert.match(result.text, /#### Upstream Run `lar-0123456789ab:2` \[deep\] — Task/);
  assert.doesNotMatch(result.text, /^# Run|^## Response/m);
  assert.match(result.text, /Full report file: `\/run`/);
  assert.match(result.text, /Done/);
});
