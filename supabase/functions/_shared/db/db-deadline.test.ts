/**
 * Client-side database deadline (2026-11-30 Postgres stall): a call the
 * database does not answer must fail within the deadline with a CLASSIFIED
 * error (`db.timeout`, 504 `db_timeout`) instead of hanging ~120 s with an
 * empty-message DBError. Uses a real supabase-js client against a local fake
 * PostgREST that NEVER answers (a stub that accepts the socket and stays silent).
 *
 * Run with: deno test --no-check -A supabase/functions/_shared/db/db-deadline.test.ts
 */
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  createDeadlineFetch,
  DB_DEADLINE_MS_DEFAULT,
  DB_HEALTH_DEADLINE_MS_DEFAULT,
  DbTimeoutError,
  isDbTimeoutError,
  resolveDeadlineMs,
} from './db-deadline.ts';
import { translateDbError } from '../api/errors.ts';
import { createTracedClient, ExportBatch, Span } from '../telemetry/otel.ts';
import { recordMemoryReads } from '../telemetry/memory-reads.ts';

const DEADLINE_MS = 200;

/** A fake PostgREST: `/hang/*` never answers, anything else answers 200 `[{"id":"1"}]` at once. */
function fakeServer() {
  // A hung request settles only when the server closes (shutdown waits for in-flight requests).
  let release: () => void = () => { /* replaced below */ };
  const closed = new Promise<void>((r) => { release = r; });
  const server = Deno.serve({ port: 0, onListen: () => { /* silent */ } }, async (req) => {
    if (new URL(req.url).pathname.includes('/hang')) { await closed; return new Response(null, { status: 503 }); }
    return new Response(JSON.stringify([{ id: '1' }]), { headers: { 'Content-Type': 'application/json' } });
  });
  const url = `http://127.0.0.1:${server.addr.port}`;
  return { url, close: async () => { release(); await server.shutdown(); } };
}

function clientFor(url: string, deadlineMs = DEADLINE_MS) {
  // deno-lint-ignore no-explicit-any
  return createClient<any>(url, 'k', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: createDeadlineFetch(deadlineMs) },
  });
}

function rootSpan() {
  const batch = new ExportBatch();
  const span = new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, batch, 2);
  return { span, batch };
}

Deno.test('a read the database never answers fails within the deadline, classified as db_timeout (504)', async () => {
  const srv = fakeServer();
  try {
    const t0 = performance.now();
    const { data, error } = await clientFor(srv.url).from('hang').select('id');
    const elapsed = performance.now() - t0;
    assert(elapsed < 2_000, `must fail near the ${DEADLINE_MS} ms deadline, took ${elapsed} ms`);
    assertEquals(data, null);
    assert(error, 'a timed-out call must surface an error');
    assert(error.message.length > 0, 'never an empty-message error');
    assertEquals(isDbTimeoutError(error), true);
    assert(elapsed < 1_000, `no library retry may multiply the deadline (took ${elapsed} ms)`);
    const mapped = translateDbError(error);
    assertEquals(mapped?.status, 504);
    assertEquals(mapped?.code, 'db_timeout');
  } finally {
    await srv.close();
  }
});

Deno.test('a timed-out WRITE is an error, never reported as success', async () => {
  const srv = fakeServer();
  try {
    const res = await clientFor(srv.url).from('hang').insert({ id: '1' }).select();
    assert(res.error, 'a write that got no answer must not look successful');
    assertEquals(res.data, null);
    assertEquals(isDbTimeoutError(res.error), true);
  } finally {
    await srv.close();
  }
});

Deno.test('a fast call is untouched by the deadline', async () => {
  const srv = fakeServer();
  try {
    const { data, error } = await clientFor(srv.url).from('ok').select('id');
    assertEquals(error, null);
    assertEquals(data, [{ id: '1' }]);
  } finally {
    await srv.close();
  }
});

Deno.test('a caller abort stays an abort, not a db timeout', async () => {
  const srv = fakeServer();
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const f = createDeadlineFetch(5_000);
    let err: unknown;
    try { await f(`${srv.url}/hang`, { signal: ac.signal }); } catch (e) { err = e; }
    assert(err, 'aborted fetch must reject');
    assertEquals(isDbTimeoutError(err), false);
  } finally {
    await srv.close();
  }
});

Deno.test('/health uses a shorter deadline than ordinary calls, and both are env-overridable', () => {
  assertEquals(DB_DEADLINE_MS_DEFAULT, 30_000); // re-tuned from 10_000: above the 10-40 s healthy burst tail
  assertEquals(DB_HEALTH_DEADLINE_MS_DEFAULT, 10_000); // re-tuned from 4_000: a slow-but-working DB must not fail the probe
  assert(DB_HEALTH_DEADLINE_MS_DEFAULT < DB_DEADLINE_MS_DEFAULT);
  assertEquals(resolveDeadlineMs('X', 10_000, () => '2500'), 2500);
  assertEquals(resolveDeadlineMs('X', 10_000, () => 'garbage'), 10_000);
  assertEquals(resolveDeadlineMs('X', 10_000, () => '-5'), 10_000);
  assertEquals(resolveDeadlineMs('X', 10_000, () => undefined), 10_000);
});

Deno.test('/health deadline expires on its own timer, before the ordinary one would', async () => {
  const srv = fakeServer();
  try {
    const health = clientFor(srv.url, 100);
    const ordinary = clientFor(srv.url, 1_500);
    const t0 = performance.now();
    await health.from('hang').select('id');
    const healthMs = performance.now() - t0;
    const t1 = performance.now();
    await ordinary.from('hang').select('id');
    const ordinaryMs = performance.now() - t1;
    assert(healthMs < ordinaryMs, `health ${healthMs} ms must beat ordinary ${ordinaryMs} ms`);
  } finally {
    await srv.close();
  }
});

Deno.test('the traced DB span carries error.type=db.timeout and status=error', async () => {
  const srv = fakeServer();
  try {
    const { span, batch } = rootSpan();
    const db = createTracedClient(clientFor(srv.url), span);
    // deno-lint-ignore no-explicit-any
    await (db as any).from('hang').select('id');
    const dbSpan = batch.drain().find((s) => s.name.includes('hang'));
    if (!dbSpan) throw new Error('expected a DB span');
    assertEquals(dbSpan.status, 'error', 'a stalled database is a server-side fault');
    assertEquals(dbSpan.attributes['error.type'], 'db.timeout');
    assertEquals(dbSpan.attributes['db.timeout'], true);
  } finally {
    await srv.close();
  }
});

Deno.test('a thrown DbTimeoutError is classified the same way', () => {
  const err = new DbTimeoutError(10_000);
  assertEquals(isDbTimeoutError(err), true);
  assertEquals(translateDbError(err)?.status, 504);
  assertEquals(isDbTimeoutError(new Error('boom')), false);
  assertEquals(isDbTimeoutError({ message: 'connection terminated', code: '08006' }), false);
});

Deno.test('fire-and-forget recordMemoryReads never throws when the database stalls', async () => {
  const srv = fakeServer();
  try {
    const { span } = rootSpan();
    // deno-lint-ignore no-explicit-any
    const db = clientFor(`${srv.url}/hang`) as any;
    recordMemoryReads(db, span, ['m1'], 'bulk'); // returns void synchronously
    await new Promise((r) => setTimeout(r, DEADLINE_MS * 3));
  } finally {
    await srv.close();
  }
});
