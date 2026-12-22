import type { AuthContext } from '../../_shared/api/auth.ts';
import { keyRestriction } from '../../_shared/api/auth.ts';
import { firstDeniedScope, restSupersededBy } from '../../_shared/api/tenant.ts';
import { withSupersededBy } from '../../_shared/provenance/record-extensions.ts';
import { badRequest, forbidden, ok } from '../../_shared/api/respond.ts';
import { validateOptionalBody, validateQuery } from '../../_shared/api/validate.ts';
import { parseScopeFilter } from '../../_shared/scope/scope.ts';
import { buildPage, decodeCursor } from '../../_shared/api/paginate.ts';
import { buildCountPage, decodeCountCursor } from '../../_shared/api/count-cursor.ts';
import { buildLastOpenedPage, decodeLastOpenedCursor } from '../../_shared/api/last-opened-cursor.ts';
import { createTracedClient } from '../../_shared/telemetry/otel.ts';
import type { Span } from '../../_shared/telemetry/otel.ts';
import {
  ListMemoriesBodySchema,
  ListMemoriesQuerySchema,
  shapeMemoryRow,
} from '../../_shared/schemas/memory.ts';
import type { MemorySort } from '../../_shared/schemas/memory.ts';
import { dimensionsFromBody, dimensionsFromQuery } from '../../_shared/schemas/dimensions.ts';
import type { MemoryDimensions } from '../../_shared/schemas/dimensions.ts';
import { retentionRpcParams } from '../../_shared/api/retention.ts';
import { likeNeedle } from '../../_shared/schemas/filter.ts';
import { expiringWindow } from '../../_shared/limits/expiring-window.ts';
import { recordMemoryReads } from '../../_shared/telemetry/memory-reads.ts';
import { CLIENT_HEADER } from '../../_shared/api/router.ts';
import { ifNoneMatchMatches, weakListEtag } from '../../_shared/api/conditional-get.ts';
import { parseUsageClient } from '../../_shared/telemetry/usage-stats.ts';
import type { DbClient } from '../../_shared/api/auth.ts';
import type { Tables } from '../../_shared/db/database.types.ts';

type MemoryRow = Tables<'memories'>;

/**
 * The list read, decoded from EITHER transport.
 *
 * `GET /memories` and `POST /memories/list` differ only in how a request is
 * spelled — a query string, where every value is a string and every dimension
 * is comma-joined, or a JSON body, where they are real types and real arrays.
 * Both decode into this shape and both hand it to the SAME reader, so the two
 * routes cannot answer differently. That is the point: the body route exists
 * because a URL cannot carry an unbounded filter bar, not because the read
 * should behave differently.
 */
interface ListParams {
  scope?: string | undefined;
  key?: string | undefined;
  key_prefix?: string | undefined;
  q?: string | undefined;
  created_since?: string | undefined;
  created_until?: string | undefined;
  sort: MemorySort;
  archived: boolean;
  expiring_within_days?: number | undefined;
  /**
   * The retention-policy preview trio — see migration 00092. Plain optional
   * scalars, like `expiring_within_days` above, not a `MemoryDimensions`
   * entry: they are numeric thresholds against `created_at`/`last_read_at`/
   * `seen_count`, not a categorical value-list.
   */
  min_age_days?: number | undefined;
  unseen_days?: number | undefined;
  max_seen_count?: number | undefined;
  max_read_count?: number | undefined;
  max_opened_count?: number | undefined;
  /**
   * The reverse directions (00113) — read conditions only, see
   * `_shared/api/retention.ts`.
   */
  opened_within_days?: number | undefined;
  min_seen_count?: number | undefined;
  min_read_count?: number | undefined;
  min_opened_count?: number | undefined;
  limit: number;
  cursor?: string | undefined;
  dimensions: MemoryDimensions;
}

/**
 * One row as `lorekit_memory_list` returns it: the `memories` columns plus the
 * org embed FLATTENED into two scalars, because a SQL function returns a table
 * and not a nested document. `total_count` (migration 00094) is a `count(*)
 * over ()` — identical on every row of the result, so it is read off the
 * first row rather than being a per-memory field; `shapeRpcRow` strips it
 * before a row is shaped into the response's `entries`.
 */
type ListRpcRow = MemoryRow & { org_name: string | null; org_slug: string | null; total_count: number | null };

/**
 * Re-nest the flattened org columns so the response body is byte-identical to
 * the one the PostgREST path produced.
 *
 * `shapeMemoryRow` is the single place an embed becomes the API's `org` field,
 * and it is deliberately total — an absent or partial embed degrades to
 * `org: null`. Handing it the `orgs` shape it already understands keeps that
 * one definition rather than adding a second flattening rule here.
 */
function shapeRpcRow(row: ListRpcRow): Record<string, unknown> {
  const { org_name, org_slug, total_count: _total_count, ...rest } = row;
  return shapeMemoryRow({
    ...rest,
    orgs:
      rest.org_id && org_name !== null && org_slug !== null
        ? { id: rest.org_id, name: org_name, slug: org_slug }
        : null,
  });
}

/**
 * `Cache-Control` for the conditional list: a private cache (the browser's) may
 * STORE the page but must revalidate before every reuse. Not `no-store`, which
 * would forbid the very cache that makes the validator useful; not `max-age`,
 * which would serve a stale list after an edit without asking.
 */
const LIST_CACHE_CONTROL = 'private, no-cache';

/**
 * Answer `GET /memories` as a conditional GET: a weak ETag on the page, and a
 * body-less 304 when the caller's `If-None-Match` names it.
 *
 * Runs AFTER the visibility-filtered query, so the validator is a hash of rows
 * this caller may already see and a 304 carries none of them: the entitlement
 * that gated the body gates the validator too, and two callers who see different
 * lists get different tags. Only the GET is conditional; `POST /memories/list`
 * (the dashboard) returns a plain 200 because a browser never revalidates a POST.
 *
 * `Vary: Authorization` beside the CORS `Vary: Origin`, because the body depends
 * on who asks; the headers are set on the 304 too (RFC 9110 §15.4.5), as is
 * `ETag`, so a cache can refresh its stored copy's validator.
 */
async function conditionalPage(
  req: Request, body: Record<string, unknown>, cors: Record<string, string>,
): Promise<Response> {
  const etag = await weakListEtag(body);
  const headers = {
    ...cors,
    ETag: etag,
    'Cache-Control': LIST_CACHE_CONTROL,
    Vary: [cors['Vary'], 'Authorization'].filter(Boolean).join(', '),
  };
  if (ifNoneMatchMatches(req.headers.get('If-None-Match'), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
}

/**
 * Run a decoded list request and shape the keyset page. Shared by both routes.
 *
 * Reads through the `lorekit_memory_list` SQL function (00067) rather than
 * composing PostgREST filters, and that is the whole point of the migration:
 * postgrest-js puts every filter in a QUERY PARAM and issues a GET, so a
 * dimension carrying a few hundred values built an internal URL the gateway
 * refused — the same wall the body transport removed on the client hop, simply
 * relocated one hop downstream where it surfaced as an unattributable 500. An
 * RPC takes `text[]` parameters over a POST body, so the value set never
 * reaches a URL on either hop and the bound is a real bound rather than a
 * function of how long the values happen to be.
 *
 * Three values are resolved HERE and passed in already-computed, so each stays
 * encoded exactly once in this repo: the `q` and `key_prefix` LIKE needles
 * (`likeNeedle`) and the expiring-soon window (`expiringWindow`). Mirroring
 * either into plpgsql is the drift 00063 and 00066 both refuse.
 */
async function respondWithPage(
  params: ListParams,
  req: Request,
  auth: AuthContext,
  db: DbClient,
  span: Span,
  cors: Record<string, string>,
): Promise<Response> {
  // Name the operation BEFORE the first early return, so a rejected request is
  // still attributable: a 400 that returns above this carries no
  // `lorekit.operation`, and the `memories.list` metric cited as the evidence
  // for this change would never show the rejections it is meant to count.
  span.setAttributes({
    'lorekit.operation': 'memories.list',
    ...(params.key ? { 'lorekit.key': params.key } : {}),
    'lorekit.limit': params.limit,
    'lorekit.archived': String(params.archived),
    'lorekit.sort': params.sort,
  });

  // `ListMemoriesQuerySchema.scope` / `ListMemoriesBodySchema.scope` are
  // `RawScopeSchema` (shape-only), so the canonical grammar runs here, where a
  // rejection can become a 400 — the rule `memories/CLAUDE.md` states and
  // `GET /memories/read-activity` already follows. A scope filter IS the
  // question; keeping an ungrammatical one and matching nothing answers a
  // different question and calls it empty. `parseScopeFilter` rejects without
  // normalising — see its docblock.
  //
  // It runs on the decoded request rather than in either entry point, so the
  // query and body transports cannot diverge on which scopes they accept.
  let scopeFilter: string | undefined;
  try {
    scopeFilter = parseScopeFilter(params.scope);
  } catch (e) {
    return badRequest((e as Error).message, undefined, cors);
  }

  if (scopeFilter) span.setAttributes({ 'lorekit.scope': scopeFilter });

  // Early refusal for a NAMED scope outside the key's allowlist (00068/00069).
  // A plain 403 beats an empty page, which reads as "there is nothing there".
  //
  // It runs AFTER the grammar check so the two rejections cannot disagree about
  // what they are rejecting: an ungrammatical scope is a 400 for every caller,
  // restricted or not, and what reaches the allowlist match is always a
  // well-formed scope. (`parseScopeFilter` rejects without normalising, so this
  // still tests the value the caller sent.)
  const deniedScope = firstDeniedScope(auth, [scopeFilter]);
  if (deniedScope !== null) {
    span.setAttributes({ 'authz.result': 'denied', 'authz.reason': 'key_scope_denied' });
    return forbidden(
      `This token is not allowed to use the scope "${deniedScope}". It is restricted to specific scopes.`,
      cors,
    );
  }

  const { dimensions: d } = params;

  // A cursor minted under the other sort order is not comparable with this one,
  // so it is ignored (→ first page) rather than silently mis-paging. Unchanged
  // contract; only the place the two halves are applied has moved.
  //
  // Three cursor FORMATS: the date sorts keep `paginate.ts`'s timestamp
  // cursor, `opened_count` (00113) uses `count-cursor.ts`'s integer one, and
  // `last_opened_at` (00115) uses `last-opened-cursor.ts`'s NULLABLE timestamp
  // — a page can end inside the never-opened tail. Each decoder rejects the
  // others' formats, so the same "wrong sort → first page" rule holds across
  // the three families as well as within the dates.
  const countSort = params.sort === 'opened_count';
  const lastOpenedSort = params.sort === 'last_opened_at';
  const dateCursor = !countSort && !lastOpenedSort && params.cursor ? decodeCursor(params.cursor) : null;
  const usableCursor = dateCursor && dateCursor.sort === params.sort ? dateCursor : null;
  const countCursor = countSort && params.cursor ? decodeCountCursor(params.cursor) : null;
  const lastOpenedCursor = lastOpenedSort && params.cursor ? decodeLastOpenedCursor(params.cursor) : null;

  // The asymmetric `(after, on_or_before]` window stays in TypeScript so the
  // `now`-relative boundary has exactly one implementation (edge-parity.spec.ts
  // guards the copy). Absent → both bounds null → the filter is not applied.
  const expiring =
    params.expiring_within_days !== undefined
      ? expiringWindow(params.expiring_within_days, new Date().toISOString())
      : null;
  if (expiring) span.setAttributes({ 'lorekit.expiring_within_days': params.expiring_within_days ?? 0 });

  const tracedDb = createTracedClient(db, span);
  const { data, error } = await tracedDb.rpc<ListRpcRow>('lorekit_memory_list', {
    // Service-role callers act as the named user; an RLS-scoped JWT caller is
    // themselves whatever they pass. Same actor rule as the other two readers,
    // and the reason this needs no separate `applyRestTenantScope`: the
    // function's own visibility predicate IS the tenant boundary.
    p_user_id: auth.userId ?? null,
    p_archived: params.archived,
    p_scope: scopeFilter ?? null,
    p_key: params.key ?? null,
    // Already LIKE-escaped; the function appends the one active wildcard.
    p_key_prefix: likeNeedle(params.key_prefix),
    p_q: likeNeedle(params.q),
    p_created_since: params.created_since ?? null,
    p_created_until: params.created_until ?? null,
    p_expires_after: expiring?.after ?? null,
    p_expires_on_or_before: expiring?.onOrBefore ?? null,
    // Empty means "not filtered", and the function reads null for that — so an
    // untouched dimension is null rather than an empty array, which `= any('{}')`
    // would turn into "matches nothing".
    p_tags: d.tags.values.length ? d.tags.values : null,
    p_tags_mode: d.tags.mode,
    p_exclude_tags: d.exclude_tags.length ? d.exclude_tags : null,
    p_source_agent: d.source_agent.values.length ? d.source_agent.values : null,
    p_source_agent_mode: d.source_agent.mode,
    p_trigger: d.trigger.values.length ? d.trigger.values : null,
    p_trigger_mode: d.trigger.mode,
    p_kind: d.kind.values.length ? d.kind.values : null,
    p_kind_mode: d.kind.mode,
    p_host: d.host.values.length ? d.host.values : null,
    p_host_mode: d.host.mode,
    p_origin_repo: d.origin_repo.values.length ? d.origin_repo.values : null,
    p_origin_repo_mode: d.origin_repo.mode,
    p_origin_branch: d.origin_branch.values.length ? d.origin_branch.values : null,
    p_origin_branch_mode: d.origin_branch.mode,
    // Already digits-only from the shared decoder; the function coerces to
    // integer and drops anything that is not, so the two agree either way.
    p_origin_pr: d.origin_pr.values.length ? d.origin_pr.values : null,
    p_origin_pr_mode: d.origin_pr.mode,
    // Slugs, resolved against the caller's visible orgs INSIDE the function —
    // which is why the owner filter no longer needs a round-trip of its own.
    p_owner: d.owner.values.length ? d.owner.values : null,
    p_owner_mode: d.owner.mode,
    // The calling key's restriction (00068/00069). 00067 moved this read into the
    // function, which took it out of `applyRestTenantScope`'s reach — so the
    // narrowing an unfiltered list needs now happens in there too. Without
    // these three, `GET /memories` is the one family a scoped key reads whole.
    p_key_scopes: keyRestriction(auth)?.scopes ?? [],
    p_key_org_access: keyRestriction(auth)?.orgAccess ?? 'all',
    p_key_org_ids: keyRestriction(auth)?.orgIds ?? [],
    p_sort: params.sort,
    // 00115: under `last_opened_at` a NULL `p_cursor_ts` with a set
    // `p_cursor_id` is meaningful — "the last page ended inside the
    // never-opened tail" — so the id alone is what tells the RPC a cursor exists.
    p_cursor_ts: usableCursor?.ts ?? lastOpenedCursor?.ts ?? null,
    p_cursor_id: usableCursor?.id ?? countCursor?.id ?? lastOpenedCursor?.id ?? null,
    // 00113: the count sort's keyset bound. The RPC reads it only when
    // `p_sort` is `opened_count`, and `p_cursor_ts` only otherwise.
    p_cursor_count: countCursor?.count ?? null,
    // limit + 1: the overflow row is what `buildPage` reads `hasMore` from.
    p_limit: params.limit + 1,
    // The retention thresholds (00092, extended to the aggregates by 00108).
    // Mapped by the shared `retentionRpcParams` rather than inline, because
    // this route is now one of FOUR that take the same parameters — the
    // list and the three aggregates describing it — and an inline copy per
    // route is how a count came to disagree with its own list in the first
    // place. `?? null` is applied there; see that module on why a truthiness
    // check would break `max_opened_count => 0`.
    ...retentionRpcParams(params),
  });
  if (error) { span.error(`DB: ${error.message}`); throw error; }

  const rows = (data ?? []) as ListRpcRow[];
  const page =
    params.sort === 'opened_count'
      ? buildCountPage(rows, params.limit)
      : params.sort === 'last_opened_at'
        ? buildLastOpenedPage(rows, params.limit)
        : buildPage(rows, params.limit, params.sort);
  // `total_count` is the SAME value on every row of `rows` (a `count(*) over
  // ()` — see migration 00094), so any row answers it; an empty result has no
  // row to read it from, and 0 matches is the exact total in that case too.
  const total = rows[0]?.total_count ?? 0;
  span.setAttributes({
    'lorekit.result_count': page.entries.length,
    'lorekit.has_more': page.hasMore,
    'lorekit.total_count': total,
  });
  // Let the router record the RECORD count (not just the call) — see
  // RESULT_COUNT_HEADER in _shared/api/router.ts.
  // `superseded_by` (00120): one query over the page, under the same
  // visibility. The list's own filters and `total` are unchanged — a superseded
  // record still appears, it is only marked.
  const links = await restSupersededBy(db, auth, span, page.entries.map((e) => e.id));
  const body = { ...page, entries: page.entries.map((e) => withSupersededBy(shapeRpcRow(e), links)), total };
  const res = req.method === 'GET' ? await conditionalPage(req, body, cors) : ok(body, cors);
  res.headers.set('X-LoreKit-Result-Count', String(page.entries.length));
  // memory.list is a BULK read (every row a listing call returned) for the
  // per-memory counter (migration 00077) — one statement for the whole page —
  // UNLESS the caller named an exact scope AND key. `(tenant, scope, key)` is
  // unique for a live row, so that combination identifies ONE specific lesson
  // exactly as `GET /:id` does; it is how both the CLI's `read`/`show` command
  // and the dashboard's lesson-by-ref lookup fetch a single lesson, since
  // neither knows its id up front. Recording it as TARGETED is what lets
  // migration 00099's last_opened_at (an agent deliberately reaching for this
  // lesson) fire from the CLI's `read` command — without this it would look
  // exactly like a bulk list and unseen_days could never resolve it.
  const readKind = scopeFilter && params.key ? 'targeted' : 'bulk';
  recordMemoryReads(db, span, page.entries.map((e) => e.id), readKind, parseUsageClient(req.headers.get(CLIENT_HEADER)));
  return res;
}

/**
 * `GET /memories` — the query-string form.
 *
 * Fully supported and unchanged: the CLI, the MCP surface and every API-token
 * caller use it, and a link carrying a handful of filters is genuinely better
 * as a URL. It is simply not a transport that SCALES — each dimension is one
 * comma-joined string capped at 2048 characters, and the whole URL has an
 * unguarded ceiling of its own — so the dashboard, whose filter bar is
 * unbounded, uses `POST /memories/list` instead.
 */
export async function handleList(
  req: Request, auth: AuthContext, db: DbClient, span: Span,
  _params: Record<string, string>, cors: Record<string, string>,
): Promise<Response> {
  const validated = validateQuery(req, ListMemoriesQuerySchema, cors);
  if (!validated.ok) return validated.response;
  const p = validated.data;

  return respondWithPage({
    scope: p.scope,
    key: p.key,
    key_prefix: p.key_prefix,
    q: p.q,
    created_since: p.created_since,
    created_until: p.created_until,
    sort: p.sort,
    archived: p.archived === 'true',
    expiring_within_days: p.expiring_within_days,
    min_age_days: p.min_age_days,
    unseen_days: p.unseen_days,
    max_seen_count: p.max_seen_count,
    max_read_count: p.max_read_count,
    max_opened_count: p.max_opened_count,
    opened_within_days: p.opened_within_days,
    min_seen_count: p.min_seen_count,
    min_read_count: p.min_read_count,
    min_opened_count: p.min_opened_count,
    limit: p.limit,
    cursor: p.cursor,
    dimensions: dimensionsFromQuery(p),
  }, req, auth, db, span, cors);
}

/**
 * `POST /memories/list` — the same read, over a JSON body.
 *
 * Exists because the Explorer's filter bar has nine dimensions whose value sets
 * are unbounded (agents invent hosts), and a query string is not a transport
 * that carries them: `ValueListSchema` rejects a dimension past 2048 characters
 * with a `400`, which the UI can only render as "Failed to load memories", and
 * even under that cap eight dimensions compose a URL past what the gateway
 * accepts — a failure that arrives with no LoreKit error envelope at all.
 * Raising the cap only moves the first wall and makes the second arrive first.
 *
 * `validateOptionalBody` so a bodiless `POST /memories/list` is the unfiltered
 * first page rather than a 400 — every field has a default, exactly the case
 * that helper exists for.
 */
export async function handleListPost(
  req: Request, auth: AuthContext, db: DbClient, span: Span,
  _params: Record<string, string>, cors: Record<string, string>,
): Promise<Response> {
  const validated = await validateOptionalBody(req, ListMemoriesBodySchema, cors);
  if (!validated.ok) return validated.response;
  const b = validated.data;

  return respondWithPage({
    scope: b.scope,
    key: b.key,
    key_prefix: b.key_prefix,
    q: b.q,
    created_since: b.created_since,
    created_until: b.created_until,
    sort: b.sort,
    archived: b.archived,
    expiring_within_days: b.expiring_within_days,
    min_age_days: b.min_age_days,
    unseen_days: b.unseen_days,
    max_seen_count: b.max_seen_count,
    max_read_count: b.max_read_count,
    max_opened_count: b.max_opened_count,
    opened_within_days: b.opened_within_days,
    min_seen_count: b.min_seen_count,
    min_read_count: b.min_read_count,
    min_opened_count: b.min_opened_count,
    limit: b.limit,
    cursor: b.cursor,
    dimensions: dimensionsFromBody(b),
  }, req, auth, db, span, cors);
}
