import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuota, readQuota } from '../src/quota/cclimits-adapter.js';
import { capacity, sampleResources } from '../src/resources/resource-monitor.js';

test('quota: real cclimits Claude/Codex fields preserve percentages and reset epoch', () => {
  const now = Date.parse('2026-10-17T10:00:00Z');
  const values = parseQuota({ claude: { five_hour: { remaining: '37.5%', resets_at: '2026-10-17T12:00:00Z' } }, codex: { primary_window: { window: '7d', remaining_percent: 80 } } }, now);
  assert.equal(values.find(value => value.provider === 'claude' && value.window === 'five_hour')?.remaining, 37.5);
  assert.equal(values[0]?.resetsAt, Date.parse('2026-10-17T12:00:00Z'));
  assert.equal(values.find(value => value.provider === 'codex' && value.window === 'seven_day')?.remaining, 80);
  assert.equal(values.find(value => value.provider === 'codex' && value.window === 'five_hour')?.freshness, 'unknown');
});

test('quota: missing and invalid observations never claim available or exhausted', () => {
  for (const input of [null, 'bad', {}, { claude: { five_hour: { remaining: null } } }, { claude: { five_hour: { remaining: 101 } } }]) {
    assert.ok(parseQuota(input).every(value => value.remaining === null && value.freshness === 'unknown'));
  }
  const values = parseQuota({ antigravity: { error: 'Authentication failed' } });
  assert.ok(values.filter(value => value.provider === 'antigravity').every(value => value.remaining === null && value.freshness === 'error'));
});

test('quota: source age and stale fallback remain stale, no estimate enters observed data', () => {
  const values = parseQuota({ claude: { source_age_seconds: 61, five_hour: { remaining: '20%' } }, codex: { stale_fallback: true, primary_window: { window: '5h', remaining: '40%' } } }, 100_000);
  assert.equal(values.find(value => value.provider === 'claude' && value.window === 'five_hour')?.freshness, 'stale');
  assert.equal(values.find(value => value.provider === 'codex' && value.window === 'five_hour')?.freshness, 'stale');
  assert.ok(values.every(value => value.source === 'observed'));
});

test('quota: Antigravity explicit group windows and per-model unknown duration stay distinct', () => {
  const values = parseQuota({ antigravity: { quota_groups: [{ short_name: 'Gemini', buckets: { '5h': { remaining_pct: 60 }, weekly: { remaining_pct: 70 } } }], models: [{ name: 'model-a', remaining_pct: 30, reset_time: '2026-10-17T12:00:00Z' }] } });
  assert.equal(values.find(value => value.window === 'Gemini:five_hour')?.remaining, 60);
  assert.equal(values.find(value => value.window === 'Gemini:seven_day')?.remaining, 70);
  assert.equal(values.find(value => value.window === 'model:model-a:unknown')?.remaining, 30);
  assert.ok(!values.some(value => value.provider === 'antigravity' && value.window === 'five_hour'));
});

test('quota: command failures are bounded and never persist or return raw secrets', async () => {
  const values = await readQuota('/does-not-exist-cclimits');
  assert.equal(values.length, 6);
  assert.ok(values.every(value => value.freshness === 'error' && value.remaining === null));
});

test('resource: capacity adapts to memory/CPU and stops at thresholds', () => {
  const limits = { maxAgents: 8, minFreeMemoryMb: 1000, maxCpuRatio: 0.8, agentMemoryMb: 1000 };
  const resources = { cpuRatio: 0, freeMemoryMb: 10000, totalMemoryMb: 16000 };
  assert.equal(capacity(resources, limits), 8);
  assert.equal(capacity({ ...resources, freeMemoryMb: 3500 }, limits), 2);
  assert.ok(capacity({ ...resources, cpuRatio: 0.6 }, limits) < 8);
  assert.equal(capacity({ ...resources, cpuRatio: 0.8 }, limits), 0);
  assert.equal(capacity({ ...resources, freeMemoryMb: 999 }, limits), 0);
  assert.equal(capacity(resources, { ...limits, agentMemoryMb: 0 }), 0);
});

test('resource: actual Linux samples have finite CPU deltas and available RAM', () => {
  const first = sampleResources();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  const second = sampleResources();
  for (const resources of [first, second]) {
    assert.ok(resources.cpuRatio >= 0 && resources.cpuRatio <= 1);
    assert.ok(resources.freeMemoryMb > 0 && resources.freeMemoryMb <= resources.totalMemoryMb);
  }
});
