/**
 * The REST auth path's token lookup (`SELECT … FROM api_tokens`) is the first DB
 * call of every request. With the database stalled it used to hang ~126 s; it
 * must now fail at the client-side deadline with a classified 504.
 *
 * Run with: deno test --no-check -A supabase/functions/_shared/api/auth.db-deadline.test.ts
 */
import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

// A PostgREST that accepts requests and never answers (the 2026-11-30 stall).
let release: () => void = () => { /* replaced below */ };
const closed = new Promise<void>((r) => { release = r; });
const server = Deno.serve({ port: 0, onListen: () => { /* silent */ } }, async () => { await closed; return new Response(null, { status: 503 }); });
Deno.env.set('SUPABASE_URL', `http://127.0.0.1:${server.addr.port}`);
Deno.env.set('SUPABASE_ANON_KEY', 'anon');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service');
Deno.env.set('DB_DEADLINE_MS', '300');

const { resolveRestAuth } = await import('./auth.ts');
const { translateDbError } = await import('./errors.ts');
const { ExportBatch, Span } = await import('../telemetry/otel.ts');

Deno.test('lk_ token lookup against a stalled database fails within the deadline as a classified 504', async () => {
  const span = new Span('lorekit.test', { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true }, new ExportBatch(), 2);
  const req = new Request('http://x/memories', { headers: { Authorization: 'Bearer lk_rw_test' } });
  const t0 = performance.now();
  let err: unknown;
  let guard: number | undefined;
  try {
    await Promise.race([
      resolveRestAuth(req, span),
      new Promise((_, rej) => { guard = setTimeout(() => rej(new Error('auth hung past 3 s: no client-side deadline')), 3_000); }),
    ]);
  } catch (e) { err = e; } finally { clearTimeout(guard); }
  const elapsed = performance.now() - t0;
  assert(err, 'a stalled lookup must fail, not authenticate');
  assert(elapsed < 3_000, `took ${elapsed} ms`);
  const mapped = translateDbError(err);
  assertEquals(mapped?.status, 504);
  assertEquals(mapped?.code, 'db_timeout');
});


Deno.test('cleanup', async () => { release(); await server.shutdown(); });
