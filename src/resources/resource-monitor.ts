import { readFileSync } from 'node:fs';
import { freemem, totalmem, availableParallelism } from 'node:os';

export type Resources = { cpuRatio: number; freeMemoryMb: number; totalMemoryMb: number; /** logical CPUs; absent = unknown (adaptive capacity then stays conservative) */ cores?: number };
type CpuSample = { idle: number; total: number };
let previous: CpuSample | undefined;

function cpuSample(): CpuSample {
  const line = readFileSync('/proc/stat', 'utf8').split('\n')[0] ?? '';
  const ticks = line.trim().split(/\s+/).slice(1).map(Number);
  if (ticks.length < 4 || ticks.some(tick => !Number.isFinite(tick))) throw new Error('Invalid CPU sample');
  // Guest ticks are included in user/nice already, so count the first eight counters only.
  return { idle: (ticks[3] ?? 0) + (ticks[4] ?? 0), total: ticks.slice(0, 8).reduce((sum, tick) => sum + tick, 0) };
}

export function sampleResources(): Resources {
  let cpuRatio = 1;
  try {
    const current = cpuSample();
    const baseline = previous;
    previous = current;
    // First sample uses a real short /proc interval rather than lifetime average or guessed load.
    if (!baseline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      const next = cpuSample();
      previous = next;
      const total = next.total - current.total;
      cpuRatio = total > 0 ? 1 - (next.idle - current.idle) / total : 1;
    } else {
      const total = current.total - baseline.total;
      cpuRatio = total > 0 ? 1 - (current.idle - baseline.idle) / total : 1;
    }
  } catch { /* Fail closed for new work when CPU observation is unavailable. */ }
  let available = freemem();
  let total = totalmem();
  try {
    const memory = readFileSync('/proc/meminfo', 'utf8');
    const availableKb = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(memory)?.[1];
    const totalKb = /^MemTotal:\s+(\d+)\s+kB$/m.exec(memory)?.[1];
    if (availableKb) available = Number(availableKb) * 1024;
    if (totalKb) total = Number(totalKb) * 1024;
  } catch { /* os fallback reports actual physical free memory conservatively. */ }
  return { cpuRatio: Math.max(0, Math.min(1, cpuRatio)), freeMemoryMb: available / 1024 ** 2, totalMemoryMb: total / 1024 ** 2, cores: availableParallelism() };
}

export function capacity(resources: Resources, limits: { maxAgents: number; minFreeMemoryMb: number; maxCpuRatio: number; agentMemoryMb: number }): number {
  if (![resources.cpuRatio, resources.freeMemoryMb, resources.totalMemoryMb, limits.maxAgents, limits.minFreeMemoryMb, limits.maxCpuRatio, limits.agentMemoryMb].every(Number.isFinite)) return 0;
  if (limits.maxAgents <= 0 || limits.agentMemoryMb <= 0 || limits.minFreeMemoryMb < 0 || limits.maxCpuRatio <= 0 || limits.maxCpuRatio > 1) return 0;
  if (resources.cpuRatio >= limits.maxCpuRatio || resources.freeMemoryMb <= limits.minFreeMemoryMb) return 0;
  const memoryCapacity = Math.floor((resources.freeMemoryMb - limits.minFreeMemoryMb) / limits.agentMemoryMb);
  const cpuCapacity = Math.ceil(limits.maxAgents * (1 - resources.cpuRatio / limits.maxCpuRatio));
  return Math.max(0, Math.min(Math.floor(limits.maxAgents), memoryCapacity, cpuCapacity));
}
