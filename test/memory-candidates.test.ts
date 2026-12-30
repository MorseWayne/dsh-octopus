import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractMemoryCandidates, normalizeMemoryCandidates } from '../src/core/memory-candidates.ts';
import { assessLocalDelivery } from '../src/core/local-turn-receipt.ts';
import { COORDINATOR_PERSONA } from '../src/core/coordinator.ts';
import { coordinatorResultPage } from '../src/adapter/dsh/coordinator-delivery.ts';

test('extracts bounded legacy Memory Candidates without treating fact text as instructions', () => {
  const candidates = extractMemoryCandidates([
    'Result',
    '### Memory Candidates',
    '- [runtime-rule] Release checks must compare the built commit and Pod version (evidence: deploy.md:42)',
    '- [project-doc] A duplicated candidate',
    '- [unknown] ignore this row',
  ].join('\n'));
  assert.deepEqual(candidates, [
    { kind: 'runtime-rule', fact: 'Release checks must compare the built commit and Pod version', evidence: 'deploy.md:42' },
    { kind: 'project-doc', fact: 'A duplicated candidate' },
  ]);
});

test('structured task reports carry candidates through delivery validation', () => {
  const response = ['```task-report', JSON.stringify({
    runId: 'lar-abc123def456', turn: 2, outcome: 'completed', summary: 'Verified the rule',
    evidence: ['deploy.md:42'], changedFiles: [], gaps: [],
    memoryCandidates: [{ kind: 'runtime-rule', fact: 'Compare the built commit and Pod version', evidence: 'deploy.md:42' }],
  }), '```'].join('\n');
  const result = assessLocalDelivery('lar-abc123def456', 2, true, response);
  assert.equal(result.receipt.delivery, 'report');
  assert.deepEqual(result.taskReport?.memoryCandidates, [{
    kind: 'runtime-rule', fact: 'Compare the built commit and Pod version', evidence: 'deploy.md:42',
  }]);
});

test('normalization deduplicates candidates and rejects malformed entries', () => {
  assert.deepEqual(normalizeMemoryCandidates([
    { kind: 'project-doc', fact: 'same', evidence: 'a:1' },
    { kind: 'project-doc', fact: 'same', evidence: 'a:1' },
    { kind: 'project-doc', fact: '' },
  ]), [{ kind: 'project-doc', fact: 'same', evidence: 'a:1' }]);
});

test('Coordinator guidance requires evidence review and official Mnemon writes', () => {
  assert.match(COORDINATOR_PERSONA, /Memory Candidates/);
  assert.match(COORDINATOR_PERSONA, /official Mnemon write tool/);
  assert.match(COORDINATOR_PERSONA, /Never ask a Worker to write memory/);
});

test('Coordinator result pages expose candidates without copying memory bodies', () => {
  const candidates = [{ kind: 'project-doc' as const, fact: 'Keep release evidence', evidence: 'release.md:8' }];
  const page = coordinatorResultPage({ runId: 'lar-abc123def456', turn: 1, status: 'completed', response: 'done', memoryCandidates: candidates });
  assert.deepEqual(page.memoryCandidates, candidates);
  assert.equal('memoryBody' in page, false);
});
