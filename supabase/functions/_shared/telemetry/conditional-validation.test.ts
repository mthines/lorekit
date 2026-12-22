/**
 * The root request span says whether a conditional GET was answered 304, and a
 * 304 reports `http.response.body.size` 0 — what lets a Dash0 query sum egress
 * by `auth.token_id` and count how many revalidations saved a download.
 *
 * Run with: deno test --no-check --node-modules-dir=none -A supabase/functions/_shared/telemetry/conditional-validation.test.ts
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { traceRequest } from './otel.ts';

type Attrs = Record<string, unknown>;

/** Run `fn` through traceRequest with export captured, and return the root span's attributes. */
async function rootAttributes(req: Request, make: () => Response): Promise<{ status: number; attrs: Attrs }> {
  const realFetch = globalThis.fetch;
  let payload: { resourceSpans: { scopeSpans: { spans: { parentSpanId?: string; attributes: { key: string; value: Record<string, unknown> }[] }[] }[] }[] } | null = null;
  Deno.env.set('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://otlp.test');
  globalThis.fetch = ((url: string, init?: { body?: string }) => {
    if (String(url).endsWith('/v1/traces') && init?.body) payload = JSON.parse(init.body);
    return Promise.resolve(new Response('{}'));
  }) as typeof fetch;
  try {
    const res = await traceRequest(req, 'lorekit.memories', () => Promise.resolve(make()));
    await res.arrayBuffer();
    await new Promise((r) => setTimeout(r, 10));
    const spans = payload!.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    const root = spans.find((s) => !s.parentSpanId)!;
    const attrs: Attrs = {};
    for (const a of root.attributes) attrs[a.key] = Object.values(a.value)[0];
    return { status: res.status, attrs };
  } finally {
    globalThis.fetch = realFetch;
    Deno.env.delete('OTEL_EXPORTER_OTLP_ENDPOINT');
  }
}

Deno.test('a 304 root span records body size 0 and that the validator matched', async () => {
  const req = new Request('http://local/memories', { headers: { 'If-None-Match': 'W/"a"' } });
  const { status, attrs } = await rootAttributes(req, () => new Response(null, { status: 304 }));
  assertEquals(status, 304);
  assertEquals(Number(attrs['http.response.body.size']), 0);
  assertEquals(attrs['http.response.status_code'] !== undefined, true);
  assertEquals(attrs['lorekit.cache.validation'], 'not_modified');
});

Deno.test('a 200 that answered a validator records that the list had changed', async () => {
  const req = new Request('http://local/memories', { headers: { 'If-None-Match': 'W/"a"' } });
  const { attrs } = await rootAttributes(req, () => new Response('{"entries":[]}', { status: 200, headers: { ETag: 'W/"b"' } }));
  assertEquals(attrs['lorekit.cache.validation'], 'modified');
  assertEquals(Number(attrs['http.response.body.size']), 14);
});

Deno.test('a 200 from a route that issues no ETag is not counted as a revalidation', async () => {
  const req = new Request('http://local/memories/scopes', { headers: { 'If-None-Match': 'W/"a"' } });
  const { attrs } = await rootAttributes(req, () => new Response('{}', { status: 200 }));
  assertEquals('lorekit.cache.validation' in attrs, false);
});

Deno.test('a request with no validator carries no cache attribute', async () => {
  const { attrs } = await rootAttributes(new Request('http://local/memories'), () => new Response('{}', { status: 200 }));
  assertEquals('lorekit.cache.validation' in attrs, false);
});
