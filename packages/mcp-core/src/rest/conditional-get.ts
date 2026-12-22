// Conditional GET for `GET /memories` — the validator and its comparison.
//
// WHY THIS EXISTS. One polling client re-downloads the same ~466 KB list every
// ten minutes, and on the free tier egress (not CPU, not invocations) is what is
// over the cap. A cache validator lets the server say "unchanged" in a
// body-less 304 instead. A 304 still costs the edge invocation and every
// database read — it removes the response body and nothing else.
//
// WHY THE ETAG IS DERIVED FROM THE RESPONSE, AND WEAK. The validator is a hash
// of the page the caller is entitled to see (the visibility-filtered rows, the
// pagination fields, `total`), so it cannot disagree with the list: an edit, an
// archive, a delete, a create, a TTL lapse, a supersede link and a protect all
// change what the page says, and so change the tag. A cheaper derivation such as
// `max(updated_at)` plus a count was rejected: it misses a delete paired with a
// create, an expiry, an org rename and a `superseded_by` change, and it would
// save no database work because the list query is the cost either way.
//
// The tag is WEAK (`W/"…"`) because the hash deliberately ignores the read
// telemetry counters (READ_TELEMETRY_FIELDS). Every bulk read bumps `read_count`
// and `last_read_at` on every row it returns (migrations 00077/00099/00104), so a
// hash over the raw body would differ on each poll and a polling client would
// never see a 304. Weak says exactly what is promised: the two representations
// are equivalent for the list's content, though not byte for byte. A client that
// revalidates therefore keeps a copy whose counters can lag the server's — the
// counters measure read traffic, not the lesson.
//
// Pure and import-free so it can be mirrored verbatim into the Deno edge tree
// (supabase/functions/_shared/api/conditional-get.ts); edge-parity.spec.ts is the
// drift guard and conditional-get.spec.ts exercises the logic here. Uses only the
// Web Crypto API, present in both Node and Deno.

/**
 * The per-row counters a read, an open or a citation moves. They are what a list
 * reports ABOUT a lesson's use, not part of the lesson, so they are left out of
 * the hash. `seen_count` and `version` stay in: a write moves them.
 */
export const READ_TELEMETRY_FIELDS: readonly string[] = [
  'read_count',
  'opened_count',
  'last_read_at',
  'last_opened_at',
  'cited_count',
  'last_cited_at',
];

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The weak ETag of a list page: `W/"<first 128 bits of SHA-256 as hex>"`, over
 * the page with every READ_TELEMETRY_FIELDS entry removed from its `entries`.
 * Does not mutate `page`.
 */
export async function weakListEtag(page: Record<string, unknown>): Promise<string> {
  const entries = Array.isArray(page['entries']) ? (page['entries'] as Record<string, unknown>[]) : [];
  const stable = {
    ...page,
    entries: entries.map((entry) => {
      const copy = { ...entry };
      for (const field of READ_TELEMETRY_FIELDS) delete copy[field];
      return copy;
    }),
  };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(stable)));
  return `W/"${hex(digest).slice(0, 32)}"`;
}

// One entity-tag: an optional weak marker, then a quoted opaque value.
const ENTITY_TAG = /(?:W\/)?"[^"]*"/g;

function opaque(tag: string): string {
  return tag.replace(/^W\//, '');
}

/**
 * Whether an `If-None-Match` header names the current ETag. This is the WEAK
 * comparison RFC 9110 §13.1.2 prescribes for `If-None-Match`: the `W/` marker is
 * ignored and the opaque values must be equal, so `"a"` matches `W/"a"` and
 * `W/"ab"` does not match `W/"a"`. `*` matches any current representation. An
 * absent, empty or unparsable header matches nothing, so the answer is a full 200.
 */
export function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const current = opaque(etag);
  for (const tag of header.match(ENTITY_TAG) ?? []) {
    if (opaque(tag) === current) return true;
  }
  return false;
}

/**
 * What the root request span says about a conditional GET, a bounded value for
 * `lorekit.cache.validation`: `not_modified` for a 304, `modified` for a 200 that
 * answered a validator AND names one itself (the list had changed, or the client's
 * tag was stale), and
 * `null` — no attribute — for everything else, so the series counts exactly the
 * requests that revalidated.
 */
export type CacheValidation = 'not_modified' | 'modified';

export function cacheValidationOf(
  method: string,
  status: number,
  ifNoneMatch: string | null,
  responseHasEtag: boolean,
): CacheValidation | null {
  if (method.toUpperCase() !== 'GET') return null;
  if (status === 304) return 'not_modified';
  // A route that issues no validator ignores If-None-Match; counting its 200s would
  // inflate the series with requests that never had a chance to revalidate.
  if (status === 200 && ifNoneMatch && responseHasEtag) return 'modified';
  return null;
}
