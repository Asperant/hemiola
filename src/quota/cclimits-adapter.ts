import {subscriptionEnv} from '../security.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type Provider = 'claude' | 'codex' | 'antigravity';
export type Snapshot = {
  provider: Provider;
  window: string;
  /** Remaining observed quota percentage, from 0 to 100. */
  remaining: number | null;
  resetsAt: number | null;
  fetchedAt: number;
  freshness: 'fresh' | 'stale' | 'unknown' | 'error';
  source: 'observed';
  /** Antigravity only: model families the CLI itself lists for this quota group (verifiable metadata for model->group matching). */
  groupFamilies?: string[];
};

type RecordValue = Record<string, unknown>;
const providers: Provider[] = ['claude', 'codex', 'antigravity'];
const execute = promisify(execFile);

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue : {};
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function percent(value: unknown): number | null {
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?%?\s*$/.test(value)) {
    value = Number(value.replace('%', '').trim());
  }
  const parsed = finite(value);
  return parsed !== null && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function reset(value: unknown): number | null {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const parsed = finite(value);
  return parsed !== null && parsed > 0 ? (parsed < 1e12 ? parsed * 1000 : parsed) : null;
}

function normalizedWindow(value: unknown): string {
  if (value === '5h' || value === 'five_hour') return 'five_hour';
  if (value === '7d' || value === 'weekly' || value === 'seven_day') return 'seven_day';
  return typeof value === 'string' && value ? value : 'unknown';
}

/** Adapt only fields documented by the pinned cclimits source; never infer a window from reset distance. */
export function parseQuota(input: unknown, now = Date.now(), ttlMs = 60_000): Snapshot[] {
  const envelope = record(input);
  const root = 'data' in envelope && 'timestamp' in envelope ? record(envelope.data) : envelope;
  const envelopeTime = finite(envelope.timestamp);
  const output: Snapshot[] = [];
  for (const provider of providers) {
    const data = record(root[provider]);
    const ageSeconds = Math.max(0, finite(data.source_age_seconds) ?? 0, finite(data.stale_age_seconds) ?? 0);
    const explicitTime = finite(data.fetchedAt) ?? finite(data.fetched_at_ms);
    const fetchedAt = explicitTime ?? (envelopeTime === null ? now - ageSeconds * 1000 : envelopeTime * 1000 - ageSeconds * 1000);
    const stale = data.source_stale === true || 'stale_fallback' in data || now - fetchedAt > ttlMs || fetchedAt > now + 1000;
    const failed = 'error' in data || data.status === 'error';
    const entries: Snapshot[] = [];
    const add = (window: string, raw: unknown) => {
      const item = record(raw);
      const remaining = percent(item.remaining_percent ?? item.remaining_pct ?? item.remaining);
      entries.push({ provider, window, remaining: failed ? null : remaining,
        resetsAt: reset(item.resets_at ?? item.reset_time), fetchedAt,
        freshness: failed ? 'error' : remaining === null ? 'unknown' : stale ? 'stale' : 'fresh', source: 'observed' });
    };
    if (provider === 'claude') {
      if ('five_hour' in data) add('five_hour', data.five_hour);
      if ('seven_day' in data) add('seven_day', data.seven_day);
      if ('opus' in data) add('opus', data.opus);
    } else if (provider === 'codex') {
      for (const key of ['primary_window', 'secondary_window']) {
        if (!(key in data)) continue;
        const item = record(data[key]);
        // The native RPC preserves actual duration; primary is not necessarily five hours.
        add(normalizedWindow(item.window), item);
      }
      if (Array.isArray(data.buckets)) {
        for (const raw of data.buckets) {
          const bucket = record(raw);
          if (!Array.isArray(bucket.windows)) continue;
          for (const value of bucket.windows) {
            const item = record(value);
            const window = normalizedWindow(item.window);
            const name = typeof bucket.limit_id === 'string' ? bucket.limit_id : 'bucket';
            if (!entries.some(entry => entry.window === window && entry.remaining === percent(item.remaining_percent ?? item.remaining))) {
              add(`${name}:${window}`, item);
            }
          }
        }
      }
    } else {
      if (Array.isArray(data.quota_groups)) {
        for (const [index, raw] of data.quota_groups.entries()) {
          const group = record(raw);
          const groupName = typeof group.short_name === 'string' ? group.short_name : `group${index}`;
          for (const [window, item] of Object.entries(record(group.buckets))) {
            add(`${groupName}:${normalizedWindow(window)}`, item);
          }
        }
      }
      if (Array.isArray(data.models)) {
        for (const raw of data.models) {
          const model = record(raw);
          if (typeof model.name === 'string') add(`model:${model.name}:unknown`, model);
        }
      }
    }
    // Unknown five-hour/week windows stay explicit; model quotas cannot stand in for them.
    for (const window of ['five_hour', 'seven_day']) {
      if (!entries.some(entry => entry.window === window || entry.window.endsWith(`:${window}`))) add(window, {});
    }
    output.push(...entries);
  }
  return output;
}

/** Command is an executable path, never a shell expression. No raw output is persisted. */
export async function readQuota(command: string, now = Date.now(), wanted: Provider[] = providers): Promise<Snapshot[]> {
  try {
    const { stdout } = await execute(command, ['--json', ...wanted.map(p => `--${p}`), '--no-cache-write', '--no-stale-fallback'], {
      timeout: 45_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', env:subscriptionEnv(), killSignal: 'SIGKILL',
    });
    return parseQuota(JSON.parse(stdout), now);
  } catch {
    return parseQuota(Object.fromEntries(wanted.map(provider => [provider, { error: 'Quota observation unavailable' }])), now);
  }
}
