// Mirror of packages/mcp-core/src/telemetry/response-size.ts, self-contained for the Deno
// edge tree. Keep behaviourally identical; the vitest suite over the mcp-core copy
// is the shared guard and `edge-parity.spec.ts` asserts the two stay in sync.
//
// The edge is the ONLY caller: `traceRequest` measures every root request span's
// response.
//
// How many bytes an edge function is about to send.
//
// Egress is what the free tier bills, and until now nothing on the request span
// said how big a response was: a key polling `GET /memories` 18 000 times a day
// looked identical whether each answer was 200 bytes or 2 MB.
//
// Bytes, not characters: `'日本'.length` is 2 but the wire carries 6, and the
// bodies measured here are JSON with arbitrary lesson text in them. The count is
// the UNCOMPRESSED size — what the handler produced. The gateway's compression
// happens after this and is not visible from inside the isolate.
//
// A `Response` body can be read once, so measuring it means taking the bytes and
// handing the caller a body to send instead. `body` is that replacement: the
// same buffer, never a second copy. No edge function streams today, but a
// `text/event-stream` response would never finish buffering, so it is returned
// untouched and unmeasured (`bytes: null`) rather than hung on.
//
// Mirrored self-contained into the Deno edge tree
// (supabase/functions/_shared/telemetry/response-size.ts) because the edge
// runtime cannot cross-import this package — the same pattern as io-ledger.ts.
// Keep the two copies behaviourally identical; the vitest suite here and
// `edge-parity.spec.ts` are the guards.

export interface MeasuredBody {
  /** UTF-8 bytes of the body; `0` for a bodiless response; `null` when not measured. */
  bytes: number | null;
  /** What to send in place of `response.body` (the original stream when not measured). */
  body: ArrayBuffer | Response['body'];
}

export async function measureResponseBody(response: Response): Promise<MeasuredBody> {
  if (response.body === null) return { bytes: 0, body: null };
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    return { bytes: null, body: response.body };
  }
  const buffer = await response.arrayBuffer();
  return { bytes: buffer.byteLength, body: buffer };
}
