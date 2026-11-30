/**
 * Client-side deadline for every database call the edge functions make.
 *
 * ── Why ───────────────────────────────────────────────────────────────────
 * During the 2026-11-30 Postgres stall every call hung 110–150 s (the role's
 * server-side `statement_timeout` is 120 s) before failing with an
 * empty-message `DBError`. Auth and `/health` both depend on the database, so
 * p95 latency hit 140 s+, requests (and the isolate's connection/CPU budget)
 * stayed open for minutes, and the synthetic health check needed minutes to
 * see a failure. A database that has not answered in ~30 s (see
 * `DB_DEADLINE_MS_DEFAULT`) is hung, not slow; the caller is better served by a
 * classified 504 than by minutes of silence.
 *
 * ── How ───────────────────────────────────────────────────────────────────
 * `createDeadlineFetch` returns a `fetch` for `createClient(..., { global: { fetch } })`.
 * supabase-js (PostgREST, GoTrue) funnels every request through it. The
 * request is aborted with `AbortSignal.timeout`; a caller-supplied signal is
 * still honoured (either one aborts).
 *
 * postgrest-js CATCHES a rejected fetch and RESOLVES `{ error, status: 0 }`
 * with the failure rendered into `error.message` — so a thrown
 * `DbTimeoutError` alone would not survive. The error therefore carries a
 * stable marker (`DB_TIMEOUT_MARKER`) in its message, and `isDbTimeoutError`
 * recognises it whether it was thrown or embedded in a resolved error.
 *
 * Nothing here retries, and a timed-out WRITE is never reported as success:
 * the call fails. The write may still have been applied server-side (the
 * client cannot know) — callers that need certainty must read back, exactly
 * as they already must for any dropped connection.
 */

/**
 * Default deadline for an ordinary database call: a BACKSTOP against hangs, not
 * a latency SLO. The 2026-11-30 stall hung calls 110-150 s; a loaded-but-working
 * database (Free plan, IO-wait bound) answered ordinary calls in 10-40+ s during
 * bursts (31 memories successes in 10-40 s, 4 mcp in 10-40 s, 16:25-17:28 UTC).
 * 30 s sits above nearly all of that tail and ~4x below the stall, so a slow
 * success stays a success and a real hang still fails fast and classified.
 * This does not fix the slowness itself.
 */
export const DB_DEADLINE_MS_DEFAULT = 30_000;
/**
 * `/health` per-call deadline. 10 s: a merely slow but working database (observed 4-10 s
 * successes) must not fail the probe, while a real hang (110 s+) still returns
 * a classified 504 `db_timeout` well inside the synthetic check's patience.
 */
export const DB_HEALTH_DEADLINE_MS_DEFAULT = 10_000;

/** Env override for the ordinary deadline, in milliseconds. */
export const DB_DEADLINE_ENV = 'DB_DEADLINE_MS';
/** Env override for the `/health` deadline, in milliseconds. */
export const DB_HEALTH_DEADLINE_ENV = 'DB_HEALTH_DEADLINE_MS';

/** `error.type` / `db.error.type` value recorded for a deadline expiry. */
export const DB_TIMEOUT_ERROR_TYPE = 'db.timeout';
/** Stable machine code in the REST response body. */
export const DB_TIMEOUT_CODE = 'db_timeout';
/** Substring present in every deadline error's message (survives postgrest-js). */
export const DB_TIMEOUT_MARKER = 'db_timeout';

/** A positive integer from the environment, else `fallback`. */
export function resolveDeadlineMs(
  envName: string,
  fallback: number,
  getEnv: (name: string) => string | undefined = (n) => {
    try { return Deno.env.get(n); } catch { return undefined; }
  },
): number {
  const raw = getEnv(envName);
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** The ordinary per-call deadline (env-overridable). */
export function dbDeadlineMs(): number {
  return resolveDeadlineMs(DB_DEADLINE_ENV, DB_DEADLINE_MS_DEFAULT);
}

/** The `/health` per-call deadline (env-overridable). */
export function dbHealthDeadlineMs(): number {
  return resolveDeadlineMs(DB_HEALTH_DEADLINE_ENV, DB_HEALTH_DEADLINE_MS_DEFAULT);
}

/** A database call exceeded its client-side deadline. */
export class DbTimeoutError extends Error {
  /**
   * `ABORT_ERR` is deliberate: postgrest-js retries a rejected idempotent GET
   * up to 3 times (1 s + 2 s + 4 s backoff) — each retry would wait another
   * full deadline — EXCEPT for an abort (`name`/`code` `AbortError`/`ABORT_ERR`),
   * which it rethrows at once. A deadline expiry is exactly an abort, so it
   * borrows the code to keep the worst case at ONE deadline. The retry policy
   * itself (library defaults, other errors) is untouched.
   */
  readonly code = 'ABORT_ERR';
  constructor(public readonly deadlineMs: number) {
    // No URL: a request URL carries filter values (token hashes).
    super(`${DB_TIMEOUT_MARKER}: database did not respond within ${deadlineMs} ms`);
    this.name = 'DbTimeoutError';
  }
}

/**
 * True for a deadline expiry, thrown (`DbTimeoutError`) or flattened into a
 * message by postgrest-js / gotrue-js (`status: 0`).
 */
export function isDbTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; message?: unknown; error?: { message?: unknown } };
  if (e.name === 'DbTimeoutError') return true;
  const message = typeof e.message === 'string' ? e.message : typeof e.error?.message === 'string' ? e.error.message : '';
  return message.includes(`${DB_TIMEOUT_MARKER}: database did not respond`);
}

/**
 * A `fetch` that aborts after `deadlineMs` and rejects with `DbTimeoutError`.
 * `baseFetch` is injectable so tests can stub the network.
 */
export function createDeadlineFetch(
  deadlineMs: number | (() => number) = dbDeadlineMs,
  baseFetch: typeof fetch = (...args) => fetch(...args),
): typeof fetch {
  return async (input, init) => {
    const ms = typeof deadlineMs === 'function' ? deadlineMs() : deadlineMs;
    const timeout = AbortSignal.timeout(ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      return await baseFetch(input, { ...init, signal });
    } catch (err) {
      // Only OUR timer's expiry is a deadline; a caller abort stays an abort.
      if (timeout.aborted && !init?.signal?.aborted) throw new DbTimeoutError(ms);
      throw err;
    }
  };
}

/** `createClient` option fragment: `createClient(url, key, { ...withDbDeadline(), auth })`. */
export function withDbDeadline(deadlineMs?: number | (() => number)) {
  return { global: { fetch: createDeadlineFetch(deadlineMs) } };
}
