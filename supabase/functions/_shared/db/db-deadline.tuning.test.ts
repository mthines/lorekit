/**
 * Deadline tuning (2026-11-30 follow-up): the deadline is a hang BACKSTOP above the
 * legitimate latency tail of a loaded-but-working database, not a cut inside it.
 * Observed 16:25-17:28 UTC: memories successes up to 40 s, health successes 4-10 s.
 *
 * Acceptance criteria covered here. AC1, AC3 and the defaults test pin the NEW values (they fail on the
 * pre-change base); AC2/AC4/AC5/AC6 are behaviour guards that hold at any deadline and must keep holding:
 *  AC1 an ordinary call answering at 12 s succeeds under the DEFAULT deadline
 *  AC2 a call that never answers still fails at the deadline, classified db_timeout / 504
 *  AC3 /health answering at 6 s succeeds under the DEFAULT health deadline
 *  AC4 /health that never answers still fails, classified
 *  AC5 a timed-out write is still not success
 *  AC6 boundaries: just under each deadline succeeds, just over fails (env-overridden short values)
 *
 * Run with: deno test --no-check -A supabase/functions/_shared/db/db-deadline.tuning.test.ts
 */
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  createDeadlineFetch,
  DB_DEADLINE_ENV,
  DB_DEADLINE_MS_DEFAULT,
  DB_HEALTH_DEADLINE_ENV,
  DB_HEALTH_DEADLINE_MS_DEFAULT,
  dbDeadlineMs,
  dbHealthDeadlineMs,
  DbTimeoutError,
  isDbTimeoutError,
} from './db-deadline.ts';
import { translateDbError } from '../api/errors.ts';

/** A network stub answering 200 after `delayMs`, or never when `delayMs` is null; honours the abort signal. */
function stub(delayMs: number | null): typeof fetch {
  return (_input, init) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      let timer: number | undefined;
      const onAbort = () => { clearTimeout(timer); reject(signal!.reason ?? new DOMException('aborted', 'AbortError')); };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      if (delayMs !== null) timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(new Response('[]')); }, delayMs);
    });
}

async function outcome(f: typeof fetch): Promise<{ ok: true; ms: number } | { ok: false; err: unknown; ms: number }> {
  const t0 = performance.now();
  try { await f('http://db/rest/v1/x'); return { ok: true, ms: performance.now() - t0 }; }
  catch (err) { return { ok: false, err, ms: performance.now() - t0 }; }
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> | T {
  const old: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { old[k] = Deno.env.get(k); if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v); }
  const restore = () => { for (const [k, v] of Object.entries(old)) { if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v); } };
  try { const r = fn(); if (r instanceof Promise) return r.finally(restore); restore(); return r; } catch (e) { restore(); throw e; }
}

Deno.test('defaults: general deadline 30 s above the observed 10-40 s burst successes\' bulk, /health 10 s; both named + env-overridable', () => {
  withEnv({ [DB_DEADLINE_ENV]: undefined, [DB_HEALTH_DEADLINE_ENV]: undefined }, () => {
    assertEquals(DB_DEADLINE_MS_DEFAULT, 30_000);
    assertEquals(DB_HEALTH_DEADLINE_MS_DEFAULT, 10_000);
    assertEquals(dbDeadlineMs(), 30_000);
    assertEquals(dbHealthDeadlineMs(), 10_000);
  });
  withEnv({ [DB_DEADLINE_ENV]: '45000', [DB_HEALTH_DEADLINE_ENV]: '7000' }, () => {
    assertEquals(dbDeadlineMs(), 45_000);
    assertEquals(dbHealthDeadlineMs(), 7_000);
  });
  // The hang protection that motivated the deadline (110-150 s stall) stays.
  assert(DB_DEADLINE_MS_DEFAULT * 3 < 110_000, 'deadline must stay well under the 110 s stall');
  assert(DB_HEALTH_DEADLINE_MS_DEFAULT < DB_DEADLINE_MS_DEFAULT);
});

Deno.test('AC1: an ordinary call answering at 12 s succeeds under the default deadline', async () => {
  await withEnv({ [DB_DEADLINE_ENV]: undefined }, async () => {
    const r = await outcome(createDeadlineFetch(dbDeadlineMs, stub(12_000)));
    assert(r.ok, `a 12 s answer must succeed (default deadline ${dbDeadlineMs()} ms)`);
  });
});

Deno.test('AC3: /health answering at 6 s succeeds under the default health deadline', async () => {
  await withEnv({ [DB_HEALTH_DEADLINE_ENV]: undefined }, async () => {
    const r = await outcome(createDeadlineFetch(dbHealthDeadlineMs, stub(6_000)));
    assert(r.ok, `a 6 s /health answer must succeed (default health deadline ${dbHealthDeadlineMs()} ms)`);
  });
});

Deno.test('AC2/AC4: a call that never answers fails at the (env-shortened) deadline, classified db_timeout 504 — general and /health', async () => {
  await withEnv({ [DB_DEADLINE_ENV]: '300', [DB_HEALTH_DEADLINE_ENV]: '200' }, async () => {
    for (const [name, fn] of [['general', dbDeadlineMs], ['health', dbHealthDeadlineMs]] as const) {
      const r = await outcome(createDeadlineFetch(fn, stub(null)));
      assert(!r.ok, `${name}: a hang must fail`);
      if (r.ok) return;
      assert(r.err instanceof DbTimeoutError);
      assertEquals(isDbTimeoutError(r.err), true);
      assertEquals((r.err as DbTimeoutError).deadlineMs, fn());
      assert((r.err as Error).message.startsWith(`db_timeout: database did not respond within ${fn()} ms`));
      const mapped = translateDbError(r.err);
      assertEquals(mapped?.status, 504);
      assertEquals(mapped?.code, 'db_timeout');
    }
  });
});

Deno.test('AC5: a timed-out write is never success (the fetch rejects; no response is fabricated)', async () => {
  const f = createDeadlineFetch(150, stub(null));
  let res: Response | undefined;
  let err: unknown;
  try { res = await f('http://db/rest/v1/memories', { method: 'POST', body: '{}' }); } catch (e) { err = e; }
  assertEquals(res, undefined);
  assertEquals(isDbTimeoutError(err), true);
});

Deno.test('AC6: boundaries — just under each deadline succeeds, just over fails (general and /health, env-overridden)', async () => {
  await withEnv({ [DB_DEADLINE_ENV]: '1000', [DB_HEALTH_DEADLINE_ENV]: '600' }, async () => {
    for (const [name, fn, under, over] of [['general', dbDeadlineMs, 500, 1700], ['health', dbHealthDeadlineMs, 250, 1200]] as const) {
      const ok = await outcome(createDeadlineFetch(fn, stub(under)));
      assert(ok.ok, `${name}: ${under} ms answer is under the ${fn()} ms deadline and must succeed`);
      const late = await outcome(createDeadlineFetch(fn, stub(over)));
      assert(!late.ok && isDbTimeoutError(late.err), `${name}: ${over} ms answer is over the ${fn()} ms deadline and must fail classified`);
    }
  });
});
