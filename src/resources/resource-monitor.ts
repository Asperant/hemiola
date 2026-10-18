import { readFileSync } from 'node:fs';
import { freemem, totalmem, availableParallelism } from 'node:os';

export type CpuState = 'measured' | 'reused' | 'unavailable';
/**
 * One timestamped reading of the machine. `cpuState` says how the CPU figure was obtained:
 *  - measured: computed from a /proc/stat window of at least `minWindowMs`;
 *  - reused: the window since the previous sample was too short (or had no tick progress), so the last VALID ratio is returned — never a guessed 100 %;
 *  - unavailable: /proc could not be read and no valid ratio exists: callers must treat this as "unknown", not as CPU pressure.
 */
export type Resources = {
  cpuRatio: number; freeMemoryMb: number; totalMemoryMb: number;
  /** logical CPUs; absent = unknown (adaptive capacity then stays conservative) */
  cores?: number;
  /** when this snapshot was taken (ms since epoch); absent in hand-made mocks */
  sampledAt?: number;
  cpuState?: CpuState;
  /** length of the /proc/stat window the CPU ratio comes from (ms) */
  cpuWindowMs?: number | null;
  /** when the CPU ratio itself was measured (differs from sampledAt when reused) */
  cpuMeasuredAt?: number | null;
};
type CpuSample = { idle: number; total: number };
export type SamplerDeps = {
  readCpu: () => CpuSample;
  readMemory: () => { availableBytes: number; totalBytes: number };
  now: () => number;
  cores: () => number;
  /** blocking wait used only for the very first sample of a process */
  wait: (ms: number) => void;
  /** shortest /proc/stat window a CPU ratio is computed from. Shorter windows hold only a handful of 10 ms ticks and read as 0 % or 100 % at random. */
  minWindowMs: number;
  firstWindowMs: number;
  /** a reused ratio older than this is no longer trusted */
  maxReuseMs: number;
};

function cpuSample(): CpuSample {
  const line = readFileSync('/proc/stat', 'utf8').split('\n')[0] ?? '';
  const ticks = line.trim().split(/\s+/).slice(1).map(Number);
  if (ticks.length < 4 || ticks.some(tick => !Number.isFinite(tick))) throw new Error('Invalid CPU sample');
  // Guest ticks are included in user/nice already, so count the first eight counters only.
  return { idle: (ticks[3] ?? 0) + (ticks[4] ?? 0), total: ticks.slice(0, 8).reduce((sum, tick) => sum + tick, 0) };
}
function memorySample(): { availableBytes: number; totalBytes: number } {
  let available = freemem();
  let total = totalmem();
  try {
    const memory = readFileSync('/proc/meminfo', 'utf8');
    const availableKb = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(memory)?.[1];
    const totalKb = /^MemTotal:\s+(\d+)\s+kB$/m.exec(memory)?.[1];
    if (availableKb) available = Number(availableKb) * 1024;
    if (totalKb) total = Number(totalKb) * 1024;
  } catch { /* os fallback reports actual physical free memory conservatively. */ }
  return { availableBytes: available, totalBytes: total };
}
export const DEFAULT_SAMPLER_DEPS: SamplerDeps = {
  readCpu: cpuSample, readMemory: memorySample, now: () => Date.now(), cores: () => availableParallelism(),
  wait: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
  minWindowMs: 250, firstWindowMs: 50, maxReuseMs: 60_000,
};

/**
 * Stateful resource sampler. The CPU ratio is the busy share of the CPU between two /proc/stat readings, so it is only meaningful over a
 * window that contains many ticks. Two samples taken microseconds apart (two consumers in the same scheduler decision) used to be read
 * as 100 % busy — the fail-closed value for "no tick elapsed" — which halved provider concurrency on an idle machine.
 * Now: a sample whose window is shorter than `minWindowMs` returns the last valid ratio and keeps the baseline, so the window keeps growing.
 */
export function createResourceSampler(deps: Partial<SamplerDeps> = {}) {
  const d: SamplerDeps = { ...DEFAULT_SAMPLER_DEPS, ...deps };
  let baseline: (CpuSample & { at: number }) | undefined;
  let last: { ratio: number; at: number; windowMs: number } | undefined;
  const measure = (from: CpuSample, to: CpuSample): number | null => {
    const total = to.total - from.total;
    if (!(total > 0)) return null;
    const idle = to.idle - from.idle;
    if (idle < 0) return null; // counters went backwards (suspend/resume, container migration): not a valid window
    return Math.max(0, Math.min(1, 1 - idle / total));
  };
  function sample(): Resources {
    const now = d.now();
    let computedNow = false;
    let readable = true;
    try {
      if (!baseline) {
        const first = d.readCpu(); const t0 = d.now();
        d.wait(d.firstWindowMs);
        const next = d.readCpu(); const t1 = d.now();
        const ratio = measure(first, next);
        baseline = { ...next, at: t1 };
        if (ratio !== null) { last = { ratio, at: t1, windowMs: Math.max(0, t1 - t0) }; computedNow = true; }
      } else {
        const current = d.readCpu(); const at = d.now();
        const window = at - baseline.at;
        if (window >= d.minWindowMs) {
          const ratio = measure(baseline, current);
          if (ratio !== null) { last = { ratio, at, windowMs: window }; baseline = { ...current, at }; computedNow = true; }
          // no usable tick progress over a long window: keep the old baseline and reuse the last valid ratio
        }
        // window too short: reuse the last valid ratio and keep the baseline, so the window keeps growing
      }
    } catch { readable = false; /* /proc unreadable */ }
    const usable = readable && last !== undefined && now - last.at <= d.maxReuseMs;
    const mem = d.readMemory();
    return {
      // Fail closed (1.0) only when no valid CPU figure exists at all; cpuState tells callers it is "unknown", not "measured busy".
      cpuRatio: usable ? Math.max(0, Math.min(1, last!.ratio)) : 1,
      freeMemoryMb: mem.availableBytes / 1024 ** 2, totalMemoryMb: mem.totalBytes / 1024 ** 2,
      cores: d.cores(), sampledAt: now,
      cpuState: usable ? (computedNow ? 'measured' : 'reused') : 'unavailable',
      cpuWindowMs: usable ? last!.windowMs : null, cpuMeasuredAt: usable ? last!.at : null,
    };
  }
  return { sample, reset: () => { baseline = undefined; last = undefined; } };
}
const defaultSampler = createResourceSampler();
export const sampleResources = (): Resources => defaultSampler.sample();

export function capacity(resources: Resources, limits: { maxAgents: number; minFreeMemoryMb: number; maxCpuRatio: number; agentMemoryMb: number }): number {
  if (![resources.cpuRatio, resources.freeMemoryMb, resources.totalMemoryMb, limits.maxAgents, limits.minFreeMemoryMb, limits.maxCpuRatio, limits.agentMemoryMb].every(Number.isFinite)) return 0;
  if (limits.maxAgents <= 0 || limits.agentMemoryMb <= 0 || limits.minFreeMemoryMb < 0 || limits.maxCpuRatio <= 0 || limits.maxCpuRatio > 1) return 0;
  if (resources.cpuRatio >= limits.maxCpuRatio || resources.freeMemoryMb <= limits.minFreeMemoryMb) return 0;
  const memoryCapacity = Math.floor((resources.freeMemoryMb - limits.minFreeMemoryMb) / limits.agentMemoryMb);
  const cpuCapacity = Math.ceil(limits.maxAgents * (1 - resources.cpuRatio / limits.maxCpuRatio));
  return Math.max(0, Math.min(Math.floor(limits.maxAgents), memoryCapacity, cpuCapacity));
}
