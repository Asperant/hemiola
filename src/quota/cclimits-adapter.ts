import {subscriptionEnv,redact} from '../security.js';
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
  /** Set on rows that carry no usable value because of a reader problem (see QuotaErrorType); `remaining` is then null, never 0. */
  errorType?: QuotaErrorType;
  /** Short, redacted reason text (never raw output, never credentials). */
  errorReason?: string;
  /** Safe reader diagnostics for error rows: which reader ran, how it ended, how long it took, how many attempts, which parser format. */
  diag?: ReaderDiag;
};
/** Why a quota observation has no usable value. auth_required: the provider says the login is missing/expired; quota_unavailable: the provider endpoint failed (HTTP error, rate limit, connection); quota_parse_error: output present but unrecognisable; quota_command_failed: the reader command failed; quota_timeout; quota_stale: a value exists but is too old; quota_reader_unsupported: the output has no recognisable quota structure for this provider. */
export type QuotaErrorType = 'auth_required' | 'quota_unavailable' | 'quota_parse_error' | 'quota_command_failed' | 'quota_timeout' | 'quota_stale' | 'quota_reader_unsupported';
export type ReaderDiag = { reader: 'cclimits'; exit: number | null; signal?: string; elapsedMs: number; attempts: number; format: 'json' | 'json-embedded' | 'none' };

type RecordValue = Record<string, unknown>;
const providers: Provider[] = ['claude', 'codex', 'antigravity'];
const QUOTA_ERROR_TYPES: QuotaErrorType[] = ['auth_required', 'quota_unavailable', 'quota_parse_error', 'quota_command_failed', 'quota_timeout', 'quota_stale', 'quota_reader_unsupported'];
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

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
/** Short, single-line, redacted text: provider messages may echo response bodies, so token-like runs are removed too. */
export function safeReason(value: unknown, max = 120): string {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
  return redact(text.replace(ANSI, '')).replace(/\s+/g, ' ').replace(/[A-Za-z0-9_\-.]{32,}/g, '[REDACTED]').trim().slice(0, max);
}
/** Classifies the reader's own error text (cclimits `error`/`details`/`hint`). Order matters: a login problem is never reported as a generic quota error. */
export function classifyReaderError(text: string): QuotaErrorType {
  if (/no credentials|token expired|re-?authenticat|unauthori[sz]ed|not (logged|signed) in|login required|\bHTTP 40[13]\b/i.test(text)) return 'auth_required';
  if (/timed? ?out|timeout|ETIMEDOUT/i.test(text)) return 'quota_timeout';
  return 'quota_unavailable';
}
/** Pulls the JSON object out of the reader output: tolerates ANSI colours, informational lines before/after it and BOM/whitespace. Null = no JSON object found. */
export function extractJson(stdout: string): { value: RecordValue; embedded: boolean } | null {
  const text = stdout.replace(ANSI, '').replace(/^\uFEFF/, '').trim();
  const direct = tryParse(text);
  if (direct) return { value: direct, embedded: false };
  for (let start = text.indexOf('{'); start !== -1 && start < text.length; start = text.indexOf('{', start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') inString = false; continue; }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { const parsed = tryParse(text.slice(start, i + 1)); if (parsed) return { value: parsed, embedded: true }; break; }
    }
  }
  return null;
}
function tryParse(text: string): RecordValue | null {
  try { const value = JSON.parse(text); return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null; } catch { return null; }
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
    const failText = failed ? [data.error, data.details, data.hint].filter(x => typeof x === 'string').join(' ') : '';
    const failType: QuotaErrorType | undefined = failed ? (typeof data.error_type === 'string' && QUOTA_ERROR_TYPES.includes(data.error_type as QuotaErrorType) ? data.error_type as QuotaErrorType : classifyReaderError(failText)) : undefined;
    const failReason = failed ? safeReason(failText || 'reader reported an error without a message') : undefined;
    const diag = record(data.diag) as unknown as ReaderDiag;
    const entries: Snapshot[] = [];
    const add = (window: string, raw: unknown) => {
      const item = record(raw);
      const remaining = percent(item.remaining_percent ?? item.remaining_pct ?? item.remaining);
      const freshness: Snapshot['freshness'] = failed ? 'error' : remaining === null ? 'unknown' : stale ? 'stale' : 'fresh';
      entries.push({ provider, window, remaining: failed ? null : remaining,
        resetsAt: reset(item.resets_at ?? item.reset_time), fetchedAt, freshness, source: 'observed',
        ...(failed ? { errorType: failType, errorReason: failReason, ...(diag.reader ? { diag } : {}) } : freshness === 'stale' ? { errorType: 'quota_stale' as const } : {}) });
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
    // A provider object with no recognisable window and no error is output we do not understand: the rows stay unknown (remaining null) and say why.
    if (!failed && !entries.some(entry => entry.remaining !== null)) {
      const why: QuotaErrorType = Object.keys(data).length ? 'quota_parse_error' : 'quota_reader_unsupported';
      for (const entry of entries) if (!entry.errorType) { entry.errorType = why; entry.errorReason = why === 'quota_parse_error' ? 'provider object has no recognisable quota window' : 'reader output has no entry for this provider'; }
    }
    output.push(...entries);
  }
  return output;
}

type Attempt = { root: RecordValue | null; fail: { type: QuotaErrorType; reason: string } | null; diag: ReaderDiag };
async function attempt(command: string, wanted: Provider[], timeoutMs: number): Promise<Attempt> {
  const started = Date.now();
  const diag = (exit: number | null, format: ReaderDiag['format'], signal?: string): ReaderDiag => ({ reader: 'cclimits', exit, ...(signal ? { signal } : {}), elapsedMs: Date.now() - started, attempts: 1, format });
  let stdout = '';
  let exit: number | null = 0;
  let failure: { type: QuotaErrorType; reason: string } | null = null;
  let signal: string | undefined;
  try {
    ({ stdout } = await execute(command, ['--json', ...wanted.map(p => `--${p}`), '--no-cache-write', '--no-stale-fallback'], {
      timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', env: subscriptionEnv(), killSignal: 'SIGKILL',
    }));
  } catch (error: any) {
    // A non-zero exit (or a warning on stderr) may still come with a usable payload: it is used if, and only if, it parses.
    stdout = typeof error?.stdout === 'string' ? error.stdout : '';
    exit = typeof error?.code === 'number' ? error.code : null;
    signal = typeof error?.signal === 'string' ? error.signal : undefined;
    const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT' || signal === 'SIGKILL';
    failure = timedOut ? { type: 'quota_timeout', reason: 'reader command exceeded its time limit' }
      : error?.code === 'ENOENT' || error?.code === 'EACCES' ? { type: 'quota_reader_unsupported', reason: `reader command is not runnable (${error.code})` }
      : { type: 'quota_command_failed', reason: `reader command exited with ${exit ?? 'no exit code'}${safeReason(error?.stderr) ? ': ' + safeReason(error.stderr, 80) : ''}` };
  }
  const json = extractJson(stdout);
  if (json && wanted.some(p => p in json.value || 'data' in json.value)) return { root: json.value, fail: null, diag: diag(exit, json.embedded ? 'json-embedded' : 'json', signal) };
  if (json) return { root: null, fail: failure ?? { type: 'quota_reader_unsupported', reason: 'reader output has no entry for the requested providers' }, diag: diag(exit, json.embedded ? 'json-embedded' : 'json', signal) };
  return { root: null, fail: failure ?? { type: 'quota_parse_error', reason: stdout.trim() ? 'reader output is not JSON' : 'reader produced no output' }, diag: diag(exit, 'none', signal) };
}
const retryable = (rows: Snapshot[]) => rows.length > 0 && rows.every(r => r.freshness === 'error' && (r.errorType === 'quota_command_failed' || (r.errorType === 'quota_unavailable' && !/\b429\b/.test(r.errorReason ?? ''))));

/**
 * Command is an executable path, never a shell expression. No raw output is persisted.
 * Every failure is typed (QuotaErrorType) with a short redacted reason; nothing is ever turned into a number. At most ONE short retry, only for providers whose
 * failure is transient (reader command failure, connection/5xx) and only when the first attempt ended quickly; rate limits (429), logins, timeouts and parse errors are not retried.
 */
export async function readQuota(command: string, now = Date.now(), wanted: Provider[] = providers, options: { retryDelayMs?: number; timeoutMs?: number } = {}): Promise<Snapshot[]> {
  const build = (a: Attempt, list: Provider[]): Snapshot[] => {
    const root = a.root ?? Object.fromEntries(list.map(provider => [provider, { error: a.fail!.reason, error_type: a.fail!.type }]));
    const rows = parseQuota(root, now);
    return rows.map(r => r.freshness === 'error' || r.errorType === 'quota_parse_error' || r.errorType === 'quota_reader_unsupported' ? { ...r, diag: a.diag } : r);
  };
  const first = await attempt(command, wanted, options.timeoutMs ?? 45_000);
  let rows = build(first, wanted).filter(r => wanted.includes(r.provider));
  const again = wanted.filter(p => retryable(rows.filter(r => r.provider === p)));
  if (again.length && first.diag.elapsedMs < 10_000) {
    await new Promise(resolve => setTimeout(resolve, options.retryDelayMs ?? 1500));
    const second = await attempt(command, again, options.timeoutMs ?? 45_000);
    const redo = build(second, again).filter(r => again.includes(r.provider)).map(r => ({ ...r, ...(r.diag ? { diag: { ...r.diag, attempts: 2 } } : {}) }));
    // A retry result replaces the first one only for the providers it was run for; its timestamp is its own (never the first attempt's).
    rows = [...rows.filter(r => !again.includes(r.provider)), ...redo];
  }
  return rows;
}
