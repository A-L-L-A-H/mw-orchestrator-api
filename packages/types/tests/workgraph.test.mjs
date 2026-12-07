import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKGRAPH_SCHEMA_VERSION,
  buildWorkUrn,
  normalizeModelTier,
  normalizeWorkCode,
  normalizeWorkStatus,
  ormPriorityToWorkPriority,
  parseWorkUrn,
  workPriorityToOrmPriority,
  workStatusToOrmState,
  workStatusToRoadmapStatus,
} from '../dist/index.js';

test('normalizeWorkCode converts dotted roadmap IDs into URN-safe codes', () => {
  assert.equal(normalizeWorkCode('M14.01'), 'M14_01');
  assert.equal(normalizeWorkCode('K0-001'), 'K0-001');
  assert.equal(normalizeWorkCode('T01'), 'T01');
  assert.throws(() => normalizeWorkCode(''), /empty code/);
});

test('buildWorkUrn and parseWorkUrn round-trip canonical roadmap and plan URNs', () => {
  const urn = buildWorkUrn({
    org: 'moonwitness',
    repo: 'mw-moonwitness',
    planId: 'roadmap',
    waveId: 'M14',
    taskCode: 'M14.01',
  });
  assert.equal(urn, 'urn:mw:work:moonwitness/mw-moonwitness:roadmap:M14/M14_01');
  assert.deepEqual(parseWorkUrn(urn), {
    org: 'moonwitness',
    repo: 'mw-moonwitness',
    planId: 'roadmap',
    waveId: 'M14',
    taskCode: 'M14_01',
  });
});

test('normalizeWorkStatus maps legacy roadmap, taskos-v2, and ORM statuses deterministically', () => {
  assert.equal(WORKGRAPH_SCHEMA_VERSION, '2.0.0');
  assert.equal(normalizeWorkStatus('complete'), 'done');
  assert.equal(normalizeWorkStatus('doing'), 'in_progress');
  assert.equal(normalizeWorkStatus('in_review'), 'review');
  assert.equal(normalizeWorkStatus('draft'), 'backlog');
  assert.equal(normalizeWorkStatus('ready'), 'todo');

  assert.equal(workStatusToRoadmapStatus('done'), 'complete');
  assert.equal(workStatusToRoadmapStatus('review'), 'in_progress');
  assert.deepEqual(workStatusToOrmState('done'), { state: 'closed', state_reason: 'completed' });
  assert.deepEqual(workStatusToOrmState('skipped'), {
    state: 'closed',
    state_reason: 'not_planned',
  });
});

test('priority and model tier mappings preserve round-trip semantics', () => {
  assert.equal(workPriorityToOrmPriority('p0'), 'critical');
  assert.equal(ormPriorityToWorkPriority('critical'), 'p0');
  assert.equal(workPriorityToOrmPriority('p2'), 'medium');
  assert.equal(ormPriorityToWorkPriority('medium'), 'p2');
  assert.equal(normalizeModelTier('flash'), 'fast');
  assert.equal(normalizeModelTier('neon'), 'standard');
  assert.equal(normalizeModelTier('argon'), 'deep');
});
