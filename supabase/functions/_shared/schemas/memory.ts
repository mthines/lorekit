// GENERATED MIRROR — do not edit.
// Source: packages/schemas/src/domain/memory.ts
// Regenerate: node scripts/codegen/sync-edge-schemas.mjs
// Why: edge functions are self-contained Deno; a bare '@lorekit/schemas/*'
// specifier needs an import map, and the local edge runtime is not given one.
import { z } from 'npm:zod@3';
import { ScopeSchema, RawScopeSchema } from './scope.ts';
import { FilterGroupSchema } from './common.ts';
import { PURGE_RETENTION_DAYS_DEFAULT } from './tool-catalog.ts';

export const MAX_VALUE_BYTES = 65_536;

// Declared in the zero-dependency tool catalog (the MCP tool docs need it and
// cannot import zod); re-exported here so existing importers are unaffected.
export { PURGE_RETENTION_DAYS_DEFAULT };

/**
 * The three KINDS of memory a self-improvement loop writes — the bucket
 * taxonomy promoted to a first-class property.
 *
 * `lesson` — a procedural "how to do better next time" rule, read every run.
 * `bus`    — a transient per-item outcome event, read only at promotion time.
 * `signal` — a durable, learned per-repo filter, read every run.
 *
 * A closed vocabulary: adding a kind is a schema change, deliberately, because
 * the three families drive different read cadences and lifetimes. `host` (the
 * owning skill/agent) is open free-text, like `source_agent`. The authoritative
 * reference is agent-skills' `agents/shared/rules/memory-buckets.md`.
 */
export const MemoryKindSchema = z.enum(['lesson', 'bus', 'signal']);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MemoryWriteSchema = z.object({
  scope: ScopeSchema, key: z.string().min(1).max(512),
  value: z.string().max(MAX_VALUE_BYTES, `value exceeds ${MAX_VALUE_BYTES} bytes`).transform((s) => s.trim()),
  tags: z.array(z.string()).optional().default([]),
  source_agent: z.string().optional(), trigger: z.string().optional(),
  created_at: z.string().optional(), org: z.string().optional(),
  // 00140: keep this record personal in a scope bound to an org.
  personal: z.boolean().optional(),
  ttl_days: z.number().int().min(1).max(365).optional(),
  clear_ttl: z.boolean().optional().default(false),
  // Taxonomy — WHAT KIND of memory this is and WHICH HOST owns it. Both are
  // optional: an older client omits them and the write path derives them from
  // the `loop::<host>-lessons` tag via `inferKindHost` (tags.ts).
  kind: MemoryKindSchema.optional(), host: z.string().max(64).optional(),
  // Provenance — where the memory was RECORDED FROM (vs `scope`, which says
  // where it applies). Every field is independently optional; the shared
  // `parseOrigin` validator (mcp-core / _shared/provenance/origin.ts) owns the shape rules.
  origin_repo: z.string().optional(), origin_branch: z.string().optional(),
  origin_commit: z.string().optional(), origin_pr: z.union([z.number(), z.string()]).optional(),
  // Which lessons this write CREDITS for shaping the run (migration 00107).
  //
  // The influence signal `opened_count / read_count` cannot give: a lesson
  // injected at session start is already in context and is applied without
  // ever being fetched, so its pull-through can be 0% while it is the most
  // load-bearing lesson in the store. This is where the only party that knows
  // — the agent — says so.
  //
  // `scope::key` strings, because that is the label the agent was already
  // handed (the SessionStart hook injects lessons under exactly that spelling),
  // and a citation that needed a different shape would put a translation step
  // between "I applied this" and saying so. The split is grammar-decided, not
  // `indexOf`/`lastIndexOf` — see `parseMemoryRef`.
  //
  // Every failure mode here is SILENT by design: an unparseable entry, one
  // naming a lesson this account cannot see, a self-citation, and anything past
  // the cap are all dropped, and the write succeeds regardless. A citation is
  // telemetry attached to a write and must never fail the write it measures —
  // the same posture `usage_events` and the read counters take.
  //
  // An entry may also be a memory id (uuid), which names the lesson even after
  // its scope or key changes (00119). `splitCitedIds` in the shared
  // record-extensions parser separates the two forms.
  cited: z.array(z.string().max(1024)).optional(),
  // Record extensions (00119). Optional and additive: a write that omits them
  // behaves exactly as before. The shared `parseRecordFields` validator
  // (mcp-core / _shared/provenance/record-extensions.ts) owns the shape rules —
  // these schemas only admit the wire types.
  //   attributes    namespaced keys (`ci.run_url`) → scalar values; merged on
  //                 update, and a null value removes the key
  //   content_type  `text/markdown` (default) or `application/json`
  //   supersedes    the id of the memory this one replaces
  attributes: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  content_type: z.string().optional(),
  supersedes: z.string().optional(),
  // Optimistic concurrency (00120): the `version` the caller last read. A write
  // whose expected_version is not the stored version is refused with
  // `version_conflict` and changes nothing; 0 means "the key must not exist
  // yet". Omitted = unchecked, exactly as before. The shared
  // `parseExpectedVersion` owns the rule; this only admits the wire type.
  expected_version: z.number().optional(),
  // Maintenance edit (00126): change the existing record for scope+key without
  // counting a sighting — `seen_count` stays as stored, an omitted tags /
  // source_agent / trigger keeps its stored value, and a key with no live
  // record is refused with `memory_not_found` instead of being created.
  // Omitted = a plain write, the next sighting. `parseEdit` owns the rule.
  edit: z.boolean().optional(),
});
export type MemoryWrite = z.infer<typeof MemoryWriteSchema>;

/**
 * `scope` is OPTIONAL on every read schema below. Omitting it resolves the key
 * across every scope the caller can see (single read) or lists account-wide
 * (the two listings) — see `scope-precedence.ts` for how a single read picks a
 * winner. The WRITE schemas keep `scope` required: a write has to be told where
 * the lesson belongs, and there is no sane default for that.
 */
export const MemoryReadSchema = z.object({ scope: ScopeSchema.optional(), key: z.string().min(1).max(512) });

/**
 * How much of each entry a list read puts on the wire.
 *
 * `full`    — every entry carries its complete `value` (the historical shape).
 * `summary` — `value` is REPLACED by `value_bytes` + a bounded `preview`.
 *
 * The split exists because the two reads answer different questions. An agent
 * deciding WHICH lessons apply to the change in front of it needs the index —
 * keys, tags, freshness — not 50 full bodies; it can then `memory.read` the
 * handful it matched. At the observed ~1.9 KB median body, a 50-entry
 * `full` list is ~95 KB of caller context, the overwhelming majority of which
 * is never consulted. `summary` is the cheap discovery half of that read.
 *
 * `full` remains the default: the parameter is additive and no existing caller
 * changes shape.
 */
export const MemoryListViewSchema = z.enum(['full', 'summary']);
export type MemoryListView = z.infer<typeof MemoryListViewSchema>;

/** Characters of `value` echoed in a `summary` entry's `preview`. */
export const LIST_PREVIEW_CHARS = 200;

export const MemoryListSchema = z.object({ scope: ScopeSchema.optional(), tags: z.array(z.string()).optional(), key_prefix: z.string().min(1).max(512).optional(), limit: z.number().int().min(1).max(100).optional().default(50), cursor: z.string().optional(), order: z.enum(['recency', 'rank']).optional().default('recency'), kind: MemoryKindSchema.optional(), host: z.string().min(1).max(64).optional(), view: MemoryListViewSchema.optional().default('full') });
export const MemoryDeleteSchema = z.object({ scope: ScopeSchema, key: z.string().min(1).max(512), force: z.boolean().optional().default(false) });
export const MemorySearchSchema = z.object({ q: z.string().min(1), scopes: z.array(RawScopeSchema).optional(), tags: z.array(z.string()).optional(), limit: z.number().int().min(1).max(100).optional().default(20), cursor: z.string().optional() });
export const MemoryArchiveSchema = z.object({ scope: ScopeSchema, key: z.string().min(1).max(512) });
export const MemoryRestoreSchema = z.object({ scope: ScopeSchema, key: z.string().min(1).max(512) });
export const MemoryListArchivedSchema = z.object({ scope: ScopeSchema.optional(), limit: z.number().int().min(1).max(100).optional().default(50) });
export const MemoryPurgeSchema = z.object({ retention_days: z.number().int().min(1).max(365).optional().default(PURGE_RETENTION_DAYS_DEFAULT) });

// REST-specific

/**
 * An ISO date (`2026-08-01`) or timestamp (`2026-08-01T12:00:00.000Z`).
 *
 * Used by the `created_since` / `created_until` list filters. A date-only
 * value already sorts as the start of that UTC day when compared against a
 * `timestamptz` column, so no client-side expansion is required. The pattern
 * is deliberately strict: these values are handed to PostgREST as filter
 * operands, and the same reasoning that makes `decodeCursor` validate its
 * `updated_at` applies here.
 */
export const TimestampFilterSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?)?$/,
    'must be an ISO date (YYYY-MM-DD) or timestamp',
  );

/**
 * Sort column for `GET /memories`. The cursor encodes whichever is chosen.
 *
 * `opened_count` (migration 00113) is "most chosen first": descending on the
 * deliberate-fetch counter, `id` breaking ties. It pages through a cursor of
 * its own (`count-cursor.ts`), because a keyset bound on an integer column
 * cannot ride in the timestamp cursor the two date sorts share.
 *
 * `last_opened_at` (migration 00115) is "recently read first": descending on
 * the last DELIBERATE agent read (00099 — a targeted `memory.read` / CLI
 * `read`, never a bulk list/search page nor a human opening the dashboard),
 * `id` breaking ties, and NULLS LAST, so lessons nothing ever opened trail the
 * list rather than lead it. Its cursor (`last-opened-cursor.ts`) carries a
 * NULLABLE timestamp, because a page can end inside that never-opened tail.
 */
export const MemorySortSchema = z.enum(['updated_at', 'created_at', 'opened_count', 'last_opened_at']);
export type MemorySort = z.infer<typeof MemorySortSchema>;

/**
 * How a multi-label `tags` filter combines.
 *
 * `any` (the default, and the historical behaviour) is Postgres' `&&` overlap —
 * a row matching at least one label. `all` is `@>` containment — a row must
 * carry EVERY named label, which is what the dashboard's label filter means.
 * `none` is the negation of `any` (`not.ov`) — a row carrying none of the named
 * labels, which is what the Explorer's "includes none" operator means. There is
 * deliberately no `not_all`: "does not carry every one of these" is a shape no
 * user has asked for and reads as a double negative in a filter pill.
 */
export const TagsModeSchema = z.enum(['any', 'all', 'none']);
export type TagsMode = z.infer<typeof TagsModeSchema>;

/**
 * How a scalar multi-value filter (`source_agent`, `trigger`, `origin_*`)
 * combines.
 *
 * `in` is disjunctive — the row's value is one of the named values, which is
 * the Explorer's `is` / `is either of`. `nin` is its negation (`not.in`), the
 * Explorer's `is not`. Stating the negation as `not.in` rather than expanding
 * it into a conjunction of `neq`s matters: NOT(a OR b) and (NOT a AND NOT b)
 * agree only while the column is NOT NULL, and every column here is nullable —
 * `not.in` keeps the two readings identical by never leaving PostgREST.
 */
export const ScalarFilterModeSchema = z.enum(['in', 'nin']);
export type ScalarFilterMode = z.infer<typeof ScalarFilterModeSchema>;

/**
 * A comma-separated list of values for a scalar multi-value filter.
 *
 * Same wire shape (and the same "a value containing a comma is unreachable
 * over this parameter" caveat) as `tags`, parsed by the same
 * `parseTagsParam` — one splitting rule for every list-valued query param,
 * rather than a second one that could round-trip differently.
 */
const ValueListSchema = z.string().min(1).max(2048);

/**
 * Retention-policy preview conditions — the SAME five thresholds
 * `GroomConditionsSchema` (`@lorekit/schemas/retention`) matches a saved policy
 * on, exposed on a read route so a caller can see exactly what a policy would
 * catch before one is ever saved ("verify before you run it").
 *
 * Shared across every route that counts or lists memories, in the arrangement
 * `dimensionBodyFields` already uses below and for the identical reason: these
 * are not five independent parameters per route, they are ONE predicate that
 * several routes must agree on. When the list applied them and `/facets`,
 * `/activity` and `/pivot` did not, the Explorer's facet counts, its five stat
 * cards and its matrix all disagreed with the list they sat above — the bug
 * migration 00108 and this spread exist to close.
 *
 * NOT a tenth entry in `MemoryFacetSchema`: a threshold has no value catalog to
 * enumerate, so it can narrow a facet count but can never BE one. See
 * `shared/dimensions.ts`.
 *
 * The bounds are copied rather than imported from `retention.ts`: that file is
 * its own domain file for the reason its header states, and `memory.spec.ts`
 * pins the two in step.
 *
 * ## The reverse directions (migration 00113) are READ-ONLY conditions
 *
 * The five above all point the retention way — "N or fewer", "not opened for
 * N days" — because they are what a groomer asks before archiving. The last
 * four are their mirrors, for the opposite question ("what is used the most?"):
 *
 * - `opened_within_days` — last deliberately fetched within N days. A lesson
 *   NEVER opened does not match, however new: unlike `unseen_days` it does not
 *   age a never-opened lesson from `created_at`, because "opened recently" is a
 *   claim about an agent's behaviour that no agent made.
 * - `min_seen_count` / `min_read_count` / `min_opened_count` — at least N.
 *   Each starts at the first value that can narrow anything: 1 for the two
 *   read counters (a floor of 0 matches every row), and 2 for `min_seen_count`,
 *   because `seen_count >= 1` is a table constraint (00059) and "written at
 *   least once" describes every memory there is.
 *
 * They are deliberately ABSENT from `GroomConditionsSchema`: archiving
 * "everything chosen at least 10 times" is not a policy anyone wants, and a
 * policy able to express it is one careless edit from archiving the most useful
 * lore in the store. So they ride here, on the four read routes, and nowhere a
 * write can reach them.
 */
const retentionConditionBodyFields = {
  min_age_days: z.number().int().min(1).max(3650).optional(),
  unseen_days: z.number().int().min(1).max(3650).optional(),
  max_seen_count: z.number().int().min(0).max(100_000).optional(),
  max_read_count: z.number().int().min(0).max(100_000).optional(),
  max_opened_count: z.number().int().min(0).max(100_000).optional(),
  opened_within_days: z.number().int().min(1).max(3650).optional(),
  min_seen_count: z.number().int().min(2).max(100_000).optional(),
  min_read_count: z.number().int().min(1).max(100_000).optional(),
  min_opened_count: z.number().int().min(1).max(100_000).optional(),
} as const;

/**
 * {@link retentionConditionBodyFields} over a query string, where every value
 * arrives as text — `z.coerce` for `expiring_within_days`' reason, with
 * `.int()` running after coercion so `7.5` and `abc` are a 400 rather than a
 * silent floor.
 */
const retentionConditionQueryFields = {
  min_age_days: z.coerce.number().int().min(1).max(3650).optional(),
  unseen_days: z.coerce.number().int().min(1).max(3650).optional(),
  max_seen_count: z.coerce.number().int().min(0).max(100_000).optional(),
  max_read_count: z.coerce.number().int().min(0).max(100_000).optional(),
  max_opened_count: z.coerce.number().int().min(0).max(100_000).optional(),
  opened_within_days: z.coerce.number().int().min(1).max(3650).optional(),
  min_seen_count: z.coerce.number().int().min(2).max(100_000).optional(),
  min_read_count: z.coerce.number().int().min(1).max(100_000).optional(),
  min_opened_count: z.coerce.number().int().min(1).max(100_000).optional(),
} as const;

export const ListMemoriesQuerySchema = z.object({
  scope: RawScopeSchema.optional(),
  key: z.string().min(1).max(512).optional(),
  /**
   * Case-insensitive PREFIX match on `key` (`key ILIKE '<prefix>%'`), distinct
   * from the exact `key` above. Backs the CLI's `--key-prefix` narrowing for
   * `dedupe`/`list`: it must be applied SERVER-side so a large scope is narrowed
   * before the page/cap is reached, not row-filtered after. LIKE metacharacters
   * in the prefix are escaped by the handler, so a literal `%`/`_` stays data.
   */
  key_prefix: z.string().min(1).max(512).optional(),
  tags: z.string().optional(),
  tags_mode: TagsModeSchema.optional().default('any'),
  /**
   * Labels the row must carry NONE of (comma-separated, like `tags`).
   *
   * An independent conjunct, ANDed with whatever `tags`/`tags_mode` ask — which
   * is what makes "tagged `perf` AND NOT tagged `flaky`" expressible: one
   * `tags` list has one mode, so it can include or exclude but never both.
   * Same `not.ov` semantics as `tags_mode=none` (carries none of them), never
   * the negation of containment. Migration 00114.
   */
  exclude_tags: z.string().optional(),
  /**
   * Case-insensitive substring match against `key` OR `value`.
   *
   * Deliberately NOT the full-text `q` of `POST /memories/search`: that one is
   * `websearch` FTS over the `fts` column (stemmed, word-boundary), which is
   * the right tool for "find lessons about auth" and the wrong one for an
   * as-you-type filter over a list the user is looking at. Both exist because
   * they answer different questions.
   */
  q: z.string().min(1).max(512).optional(),
  /** Inclusive lower bound on `created_at`. */
  created_since: TimestampFilterSchema.optional(),
  /** EXCLUSIVE upper bound on `created_at` — the window is `[since, until)`. */
  created_until: TimestampFilterSchema.optional(),
  /**
   * Provenance and authorship filters — the dimensions the Explorer's filter
   * menu exposes beside labels (`GET /memories/facets` enumerates their values
   * with counts).
   *
   * Each is a comma-separated value list combined by its own `*_mode`
   * (`in` — the default — or `nin`), and the dimensions AND together: the
   * Linear model of "OR within a filter type, AND across filter types", which
   * is the only combination a flat filter bar can render unambiguously.
   * Anything richer (cross-type OR, nested groups) belongs in
   * `POST /memories/search`'s `filter` tree, which already expresses it.
   */
  source_agent: ValueListSchema.optional(),
  source_agent_mode: ScalarFilterModeSchema.optional().default('in'),
  trigger: ValueListSchema.optional(),
  trigger_mode: ScalarFilterModeSchema.optional().default('in'),
  /**
   * Taxonomy filters — the bucket KIND (`lesson`/`bus`/`signal`) and the owning
   * HOST. Same comma-list + `*_mode` shape as the scalar filters above, so
   * `?kind=lesson&host=reviewer` reads "reviewer's lessons".
   */
  kind: ValueListSchema.optional(),
  kind_mode: ScalarFilterModeSchema.optional().default('in'),
  host: ValueListSchema.optional(),
  host_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_repo: ValueListSchema.optional(),
  origin_repo_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_branch: ValueListSchema.optional(),
  origin_branch_mode: ScalarFilterModeSchema.optional().default('in'),
  /**
   * Pull-request numbers. Non-numeric entries are dropped by the handler
   * rather than 400ing the whole request: the list arrives from a hand-editable
   * URL, and one bad entry should narrow the filter, not break the page.
   */
  origin_pr: ValueListSchema.optional(),
  origin_pr_mode: ScalarFilterModeSchema.optional().default('in'),
  /**
   * Ownership filter — the literal `personal` (rows with no org) plus one value
   * per org the caller belongs to, keyed by the org SLUG (stable, unlike its
   * uuid or display name). Same comma-list + `*_mode` shape as the scalar
   * dimensions above, so `?owner=personal,acme` reads "my personal lore or
   * acme's". A slug the caller is not a member of matches nothing. This was the
   * one dimension the dashboard used to narrow CLIENT-side; it is server-side
   * now (migration 00064) so the list, the facet counts and the stat header
   * agree.
   */
  owner: ValueListSchema.optional(),
  owner_mode: ScalarFilterModeSchema.optional().default('in'),
  sort: MemorySortSchema.optional().default('updated_at'),
  archived: z.enum(['true','false']).optional().default('false'),
  /**
   * "Expiring soon": keep only memories whose TTL runs out within the next N
   * days — `expires_at` in `(now, now + N days]`.
   *
   * A RELATIVE horizon rather than an absolute `expires_before` timestamp,
   * because this parameter's job is to back a shareable, bookmarkable view.
   * "Expiring in the next 7 days" stays true tomorrow; `expires_before=<a
   * Tuesday>` silently becomes a view of the past. The bound is computed
   * per-request by `expiringWindow`, which owns the boundary semantics.
   *
   * Composes with the other filters rather than overriding them: with the
   * default `archived=false` it narrows the live rows (the only combination the
   * Explorer's Status control produces), and `archived=true` alongside it reads
   * as "archived AND expiring soon" instead of being rejected — a filter that
   * 400s on a combination the grammar can express is a worse surprise than an
   * empty page.
   *
   * Bounds mirror `TTL_MIN_DAYS`/`TTL_MAX_DAYS` (`@lorekit/mcp-core`'s `ttl.ts`)
   * and `EXPIRING_WITHIN_DAYS_MIN`/`_MAX` (`expiring-window.ts`); the literals
   * are repeated here because `@lorekit/schemas` deliberately depends on
   * nothing, exactly as `ttl_days` above already does. `expiring-window.spec.ts`
   * asserts the two agree, so the duplication cannot drift silently.
   *
   * `z.coerce` because every query param arrives as a string; `.int()` runs
   * after coercion, so `7.5` and `abc` are a 400 rather than a silent floor.
   */
  expiring_within_days: z.coerce.number().int().min(1).max(365).optional(),
  /** See {@link retentionConditionQueryFields} — the shared five thresholds. */
  ...retentionConditionQueryFields,
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  cursor: z.string().optional(),
});
export type ListMemoriesQuery = z.infer<typeof ListMemoriesQuerySchema>;

// `tags` carries no default here: the handler needs to tell an OMITTED tag list
// from an empty one, because an `edit` (00126) keeps the stored tags when they
// are omitted. A plain write still stores `[]` for an omitted list (the
// handler's `?? []`).
export const CreateMemoryBodySchema = MemoryWriteSchema.extend({ scope: RawScopeSchema, tags: z.array(z.string()).optional() });
export type CreateMemoryBody = z.infer<typeof CreateMemoryBodySchema>;

/**
 * DELETE /memories and DELETE /memories/:id query params.
 *
 * Not derivable from MemoryDeleteSchema: that one is the MCP tool shape, where
 * `scope`/`key` are required and `force` arrives as a real boolean over JSON-RPC.
 * Over HTTP every query param is a string, so `force` is an enum coerced by the
 * handler, and scope+key are optional because the `/:id` form supplies neither.
 * `RawScopeSchema` (shape-only) rather than `ScopeSchema` for the same reason the
 * other REST schemas use it — normalisation happens downstream.
 *
 * `org` names an organization slug and switches the handler onto the role-gated
 * `memory_delete` RPC (00020), exactly as the MCP `memory.delete` tool's `org`
 * argument does. It is keyed on the natural key, so it is only valid together
 * with `scope` + `key` — the `/:id` form plus `org` is rejected as a 400.
 */
export const DeleteMemoryQuerySchema = z.object({
  scope: RawScopeSchema.optional(),
  key: z.string().min(1).max(512).optional(),
  force: z.enum(['true', 'false']).optional().default('false'),
  org: z.string().min(1).max(50).optional(),
});
export type DeleteMemoryQuery = z.infer<typeof DeleteMemoryQuerySchema>;

/**
 * POST /memories/restore body — the natural-key form the CLI uses.
 * Shape-compatible with the MCP `MemoryRestoreSchema` but with `RawScopeSchema`,
 * matching every other REST body schema in this file.
 */
export const RestoreMemoryBodySchema = z.object({
  scope: RawScopeSchema,
  key: z.string().min(1).max(512),
  // 00140: restore that org's record, as `org` does on delete.
  org: z.string().min(1).max(50).optional(),
});
export type RestoreMemoryBody = z.infer<typeof RestoreMemoryBodySchema>;

/**
 * POST /memories/purge body. Identical field semantics to the MCP
 * `MemoryPurgeSchema`; kept as a separate export so the REST body can evolve
 * (extra fields) without changing the MCP tool contract, and so the OpenAPI
 * registration names a REST-shaped component.
 */
export const PurgeMemoriesBodySchema = z.object({
  retention_days: z.coerce.number().int().min(1).max(365).optional().default(PURGE_RETENTION_DAYS_DEFAULT),
});
export type PurgeMemoriesBody = z.infer<typeof PurgeMemoriesBodySchema>;

/** `200 { restored: true }` from POST /memories/restore and /memories/:id/restore. */
export const RestoreResponseSchema = z.object({ restored: z.boolean() });
export type RestoreResponse = z.infer<typeof RestoreResponseSchema>;

/** `200 { purged: <number> }` from POST /memories/purge and /memories/purge-expired. */
export const PurgeResponseSchema = z.object({ purged: z.number().int().nonnegative() });
export type PurgeResponse = z.infer<typeof PurgeResponseSchema>;

/** One row of GET /memories/scopes — a distinct scope with its non-archived count. */
export const ScopeCountSchema = z.object({
  scope: z.string(),
  count: z.number().int().nonnegative(),
  /**
   * Most recent `created_at` among the counted rows, or `null` for a scope
   * whose rows are all archived/expired (which cannot happen while `count`
   * is derived from the same predicate, but the column is nullable in SQL).
   *
   * Exists so a caller can render "last activity" per scope WITHOUT falling
   * back to listing rows and reducing them client-side — the row-cap trap this
   * endpoint exists to avoid.
   */
  last_activity: z.string().nullable().optional(),
});
export type ScopeCount = z.infer<typeof ScopeCountSchema>;

export const ScopesResponseSchema = z.object({ scopes: z.array(ScopeCountSchema) });
export type ScopesResponse = z.infer<typeof ScopesResponseSchema>;

// ── GET /memories/quota ──────────────────────────────────────────────────────

/**
 * `GET /memories/quota` — the caller's active memories against their plan's cap,
 * shaped by `memoryQuotaFromRow` (`packages/mcp-core/src/limits/memory-quota.ts`).
 */
export const MemoryQuotaResponseSchema = z.object({
  /** Plan name; `free` when the caller has no plan row. */
  plan: z.string(),
  /** Personal active memories, the personal cap, and the writes left under it. */
  personal: z.object({
    count: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    remaining: z.number().int().nonnegative(),
  }),
  /**
   * Active org-owned memories across the orgs the caller reaches (each org has its own cap):
   * every org it belongs to, or only those its token's tenancy admits (`0` under `personal`).
   */
  org_count: z.number().int().nonnegative(),
  /** `personal.count + org_count` — every active memory the caller can see. */
  total: z.number().int().nonnegative(),
});
export type MemoryQuotaResponse = z.infer<typeof MemoryQuotaResponseSchema>;

// ── GET /memories/tags ───────────────────────────────────────────────────────

/**
 * Query params for `GET /memories/tags`.
 *
 * `archived` partitions exactly as `GET /memories` does: the catalog must
 * describe the population it will be used to filter, and active and archived
 * are different populations (an archive-only label is missing from the active
 * catalog, and the counts differ).
 */
export const ListTagsQuerySchema = z.object({
  archived: z.enum(['true', 'false']).optional().default('false'),
});
export type ListTagsQuery = z.infer<typeof ListTagsQuerySchema>;

/** One row of GET /memories/tags — a distinct label with how many rows carry it. */
export const TagCountSchema = z.object({
  tag: z.string(),
  count: z.number().int().nonnegative(),
});
export type TagCount = z.infer<typeof TagCountSchema>;

export const TagsResponseSchema = z.object({ tags: z.array(TagCountSchema) });
export type TagsResponse = z.infer<typeof TagsResponseSchema>;

// ── GET /memories/facets ─────────────────────────────────────────────────────

/**
 * The dimensions `GET /memories/facets` enumerates.
 *
 * These are exactly the columns `GET /memories` can filter on by value, so the
 * catalog can never offer a value the list route will not accept — the failure
 * mode a hand-maintained picker list eventually reaches.
 *
 * `tag` overlaps `GET /memories/tags` deliberately. That endpoint is the
 * single-dimension label catalog the CLI and older clients call, and removing
 * it would be a breaking change; this one answers "every filterable dimension
 * in one round trip", which is what a multi-dimension filter menu needs to
 * offer cross-type type-ahead before the user has picked a dimension. Both
 * read the same rows under the same predicate (migrations 00050 / 00052), so
 * the `tag` rows of the two responses agree by construction.
 */
export const MemoryFacetSchema = z.enum([
  'tag',
  'source_agent',
  'trigger',
  'kind',
  'host',
  'origin_repo',
  'origin_branch',
  'origin_pr',
  // Ownership (migration 00064): `personal` for org_id-null rows, else the
  // owning org's slug. Enumerated with per-value counts like every other
  // dimension, so the filter menu offers Personal / {org} with drill-down.
  'owner',
]);
export type MemoryFacet = z.infer<typeof MemoryFacetSchema>;

/**
 * Query params for `GET /memories/facets`.
 *
 * `archived` partitions for `GET /memories/tags`' reason verbatim: a catalog
 * must describe the population it will be used to filter, and active and
 * archived are different populations.
 */
export const ListFacetsQuerySchema = z.object({
  archived: z.enum(['true', 'false']).optional().default('false'),
  /**
   * Restrict the response to these dimensions (comma-separated). Absent means
   * every dimension. A menu that has already drilled into one dimension can
   * refresh just that one instead of re-reading the whole catalog.
   */
  facets: z.string().optional(),
  /**
   * The caller's CURRENTLY-APPLIED filters — the DIMENSION filters of
   * `GET /memories`, named identically so a menu CAN pass its filter state
   * verbatim. When any are present the counts become drill-down: each dimension
   * is counted with every OTHER active filter applied but not its own
   * (self-exclusion, migration 00057), so a value's count is what selecting it
   * would actually yield. Absent → the global catalog, unchanged.
   *
   * The dashboard's Explorer passes its active filter bar AND the selected
   * `scope` here (`listFacetsRequest` ← `filtersToFacetParams` plus
   * `useFacetCatalog`'s `scope`), so its filter-menu counts drill down and match
   * the scoped list. All nine dimensions — `kind`, `host` and `owner` included
   * — now have a filter pill, so every facet this route can emit is one the
   * menu can act on.
   *
   * The five retention thresholds and the `created_since`/`created_until`
   * window ARE mirrored (migration 00108). They are not dimensions and emit no
   * facet rows of their own; they narrow the population every dimension is
   * counted over, which is what makes a count agree with the list above it.
   * Before 00108 they were absent here, so setting any of them moved the list
   * and left every facet count, stat card and matrix cell unchanged.
   *
   * `ListMemoriesQuerySchema`'s remaining non-dimension filters — `q`, `key`
   * and `expiring_within_days` — are still deliberately NOT mirrored, so with a
   * search or an expiring-soon horizon active a count is an upper bound on the
   * yield rather than the exact figure. Mirroring `q` would mean a second
   * implementation of `likeNeedle`'s LIKE escaping inside plpgsql, and
   * mirroring `expiring_within_days` a second implementation of
   * `expiringWindow`'s `now`-relative boundary — a filter value is encoded
   * exactly one way in this repo. The retention thresholds carry no such cost:
   * `lorekit_match_retention` is one `immutable` SQL helper taking already-
   * computed cutoff timestamps, so the `now`-relative boundary is still
   * resolved exactly once, by the caller.
   *
   * A value whose count falls to zero under the other dimensions' filters emits
   * no row at all — the same omission a null column value has — so it leaves
   * the menu until the filter is cleared.
   */
  scope: RawScopeSchema.optional(),
  tags: z.string().optional(),
  tags_mode: TagsModeSchema.optional().default('any'),
  /** Labels the row must carry NONE of — see `ListMemoriesQuerySchema.exclude_tags`. */
  exclude_tags: z.string().optional(),
  source_agent: ValueListSchema.optional(),
  source_agent_mode: ScalarFilterModeSchema.optional().default('in'),
  trigger: ValueListSchema.optional(),
  trigger_mode: ScalarFilterModeSchema.optional().default('in'),
  kind: ValueListSchema.optional(),
  kind_mode: ScalarFilterModeSchema.optional().default('in'),
  host: ValueListSchema.optional(),
  host_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_repo: ValueListSchema.optional(),
  origin_repo_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_branch: ValueListSchema.optional(),
  origin_branch_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_pr: ValueListSchema.optional(),
  origin_pr_mode: ScalarFilterModeSchema.optional().default('in'),
  owner: ValueListSchema.optional(),
  owner_mode: ScalarFilterModeSchema.optional().default('in'),
  /** Inclusive lower bound on `created_at` — mirrors `GET /memories`. */
  created_since: TimestampFilterSchema.optional(),
  /** EXCLUSIVE upper bound on `created_at` — the window is `[since, until)`. */
  created_until: TimestampFilterSchema.optional(),
  ...retentionConditionQueryFields,
});
export type ListFacetsQuery = z.infer<typeof ListFacetsQuerySchema>;

/** One `(facet, value)` cell: how many visible memories carry that value. */
export const FacetValueSchema = z.object({
  facet: MemoryFacetSchema,
  value: z.string(),
  count: z.number().int().nonnegative(),
});
export type FacetValue = z.infer<typeof FacetValueSchema>;

export const FacetsResponseSchema = z.object({ facets: z.array(FacetValueSchema) });
export type FacetsResponse = z.infer<typeof FacetsResponseSchema>;

// ── GET/POST /memories/pivot ─────────────────────────────────────────────────

/**
 * How many cells a pivot may return.
 *
 * A pivot is `rows x columns`, so its size is the PRODUCT of two dimensions'
 * cardinalities — `origin_branch` x `tag` over a real account is tens of
 * thousands of cells, and a grid nobody can read costs the same round trip as
 * one they can. The cap is applied in SQL (`p_limit`, ordered count desc) so
 * the cells that survive truncation are the dense ones worth drawing.
 *
 * 400 is comfortably above what a legible matrix renders (the dashboard draws
 * at most 12 x 9) while leaving room for a caller doing its own layout.
 */
export const PIVOT_LIMIT_MAX = 2000;
export const PIVOT_LIMIT_DEFAULT = 400;

/**
 * Query params for `GET /memories/pivot` — the two-dimensional facet count.
 *
 * This is `GET /memories/facets` with a second group-by, and deliberately not a
 * new vocabulary: `row` and `col` are `MemoryFacet`s, the filter params are the
 * same dimension params every read on this function takes, and a cell maps back
 * onto two ordinary filters. A client that can build a facet request can build
 * this one.
 *
 * **Both axes are self-excluded from the filters.** 00057 established that a
 * facet is counted with every OTHER active filter applied but not its own; a
 * pivot has two dimensions in that position, so both are excluded. The
 * consequence is the whole point: a caller that turns a cell into
 * `row_facet in [x] AND col_facet in [y]` and asks again still gets every other
 * cell back, so the grid stays navigable instead of collapsing to the one cell
 * that was clicked.
 *
 * `row` and `col` MAY be the same facet — the result is that dimension's
 * diagonal, which is a legitimate (if dull) question rather than something to
 * reject.
 *
 * Inherits `GET /memories/facets`' two reading caveats verbatim: a pair whose
 * count falls to zero emits no row, and `q` / `key` / `created_since` /
 * `created_until` / `expiring_within_days` are NOT mirrored, so under a search
 * or a date window a count is an upper bound rather than the exact yield.
 */
export const PivotQuerySchema = z.object({
  row: MemoryFacetSchema,
  col: MemoryFacetSchema,
  archived: z.enum(['true', 'false']).optional().default('false'),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(PIVOT_LIMIT_MAX))
    .optional(),
  scope: RawScopeSchema.optional(),
  tags: z.string().optional(),
  tags_mode: TagsModeSchema.optional().default('any'),
  /** Labels the row must carry NONE of — see `ListMemoriesQuerySchema.exclude_tags`. */
  exclude_tags: z.string().optional(),
  source_agent: ValueListSchema.optional(),
  source_agent_mode: ScalarFilterModeSchema.optional().default('in'),
  trigger: ValueListSchema.optional(),
  trigger_mode: ScalarFilterModeSchema.optional().default('in'),
  kind: ValueListSchema.optional(),
  kind_mode: ScalarFilterModeSchema.optional().default('in'),
  host: ValueListSchema.optional(),
  host_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_repo: ValueListSchema.optional(),
  origin_repo_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_branch: ValueListSchema.optional(),
  origin_branch_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_pr: ValueListSchema.optional(),
  origin_pr_mode: ScalarFilterModeSchema.optional().default('in'),
  owner: ValueListSchema.optional(),
  owner_mode: ScalarFilterModeSchema.optional().default('in'),
  /** Inclusive lower bound on `created_at` — mirrors `GET /memories`. */
  created_since: TimestampFilterSchema.optional(),
  /** EXCLUSIVE upper bound on `created_at` — the window is `[since, until)`. */
  created_until: TimestampFilterSchema.optional(),
  ...retentionConditionQueryFields,
});
export type PivotQuery = z.infer<typeof PivotQuerySchema>;

/** One `(row, col)` cell: how many visible memories carry BOTH values. */
export const PivotCellSchema = z.object({
  row: z.string(),
  col: z.string(),
  count: z.number().int().nonnegative(),
});
export type PivotCell = z.infer<typeof PivotCellSchema>;

/**
 * The pivot response.
 *
 * `row`/`col` echo the requested facets so a client holding several pivots in
 * flight can tell them apart without threading its own request id, and
 * `truncated` says whether {@link PIVOT_LIMIT_MAX} cut the grid — a silent
 * truncation would read as "those pairs do not exist".
 */
export const PivotResponseSchema = z.object({
  row: MemoryFacetSchema,
  col: MemoryFacetSchema,
  cells: z.array(PivotCellSchema),
  truncated: z.boolean(),
});
export type PivotResponse = z.infer<typeof PivotResponseSchema>;

// ── GET /memories/activity ───────────────────────────────────────────────────

/** Bucket granularity for `GET /memories/activity`. */
export const ActivityBucketUnitSchema = z.enum(['hour', 'day']);
export type ActivityBucketUnit = z.infer<typeof ActivityBucketUnitSchema>;

/**
 * Query params for `GET /memories/activity`.
 *
 * The window is half-open `[since, until)`, matching `GET /memories/usage`.
 * Both bounds are optional; `until` defaults to now and `since` to the start
 * of the retention window the handler picks, so a bare call is still bounded.
 *
 * `scope` + the DIMENSION filters (`tags`, `source_agent`, `trigger`, `kind`,
 * `host`, `origin_repo/branch/pr`, each with its `*_mode`) are the SAME params
 * `GET /memories` and `GET /memories/facets` take, named identically so the
 * Explorer's stat header can pass its filter bar verbatim (`filtersToQueryParams`
 * ← the one translation the list uses). They narrow the written/scopes counts so
 * the header agrees with the list beneath it (migration 00063, applying the same
 * predicate as `lorekit_memory_facets`). Absent → unfiltered, byte-for-byte the
 * pre-00063 aggregate.
 *
 * Like `ListFacetsQuery`, the NON-dimension filters — `q`, `key`,
 * `created_since/until`, `expiring_within_days` — are deliberately NOT mirrored:
 * a filter value is encoded exactly one way in this repo, and mirroring `q`
 * would mean a second `likeNeedle` inside plpgsql. So under an active SEARCH the
 * counts are an upper bound on the yield, not the exact figure — the same
 * documented caveat the facets menu carries.
 */
export const ActivityQuerySchema = z.object({
  bucket: ActivityBucketUnitSchema.optional().default('day'),
  since: TimestampFilterSchema.optional(),
  until: TimestampFilterSchema.optional(),
  scope: RawScopeSchema.optional(),
  tags: z.string().optional(),
  tags_mode: TagsModeSchema.optional().default('any'),
  /** Labels the row must carry NONE of — see `ListMemoriesQuerySchema.exclude_tags`. */
  exclude_tags: z.string().optional(),
  source_agent: ValueListSchema.optional(),
  source_agent_mode: ScalarFilterModeSchema.optional().default('in'),
  trigger: ValueListSchema.optional(),
  trigger_mode: ScalarFilterModeSchema.optional().default('in'),
  kind: ValueListSchema.optional(),
  kind_mode: ScalarFilterModeSchema.optional().default('in'),
  host: ValueListSchema.optional(),
  host_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_repo: ValueListSchema.optional(),
  origin_repo_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_branch: ValueListSchema.optional(),
  origin_branch_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_pr: ValueListSchema.optional(),
  origin_pr_mode: ScalarFilterModeSchema.optional().default('in'),
  owner: ValueListSchema.optional(),
  owner_mode: ScalarFilterModeSchema.optional().default('in'),
  // `since`/`until` above already bound `created_at`, so this route needs no
  // separate `created_since`/`created_until` pair — only the thresholds.
  ...retentionConditionQueryFields,
});
export type ActivityQuery = z.infer<typeof ActivityQuerySchema>;

/**
 * One `(bucket, scope)` cell: how many memories were created in that UTC
 * hour/day under that scope.
 *
 * Aggregated in Postgres for the same reason `GET /memories/scopes` is — a
 * client that instead selects raw rows and tallies them silently loses whole
 * periods once the row count passes PostgREST's cap. `bucket` is the UTC start
 * of the interval, so a client bucketing by UTC hour/day tallies identically.
 */
export const ActivityBucketSchema = z.object({
  bucket: z.string(),
  scope: z.string(),
  count: z.number().int().nonnegative(),
});
export type ActivityBucket = z.infer<typeof ActivityBucketSchema>;

export const ActivityResponseSchema = z.object({
  bucket: ActivityBucketUnitSchema,
  since: z.string(),
  until: z.string(),
  buckets: z.array(ActivityBucketSchema),
});
export type ActivityResponse = z.infer<typeof ActivityResponseSchema>;

// ── GET /memories/read-activity ──────────────────────────────────────────────

/**
 * Query params for `GET /memories/read-activity`.
 *
 * Deliberately identical in shape to {@link ActivityQuerySchema} — the two
 * endpoints answer the same question about opposite verbs (written vs read),
 * so a caller charting both uses one set of parameters. The bucket enum is
 * REUSED rather than redeclared: a granularity admitted by one and not the
 * other would be a trap for exactly the caller rendering them side by side.
 *
 * `scope` is an optional exact-match FILTER (migration 00058). It is
 * `RawScopeSchema` (shape-only) rather than `ScopeSchema` so the canonical
 * normalisation happens once, in the handler, which can turn a rejection into a
 * 400 — the `?correlation_id=` precedent. Because the metric is additive, the
 * filtered buckets SUM to the per-scope headline; there is no separate total
 * endpoint that could drift from the bars drawn above it.
 */
export const ReadActivityQuerySchema = z.object({
  bucket: ActivityBucketUnitSchema.optional().default('day'),
  since: TimestampFilterSchema.optional(),
  until: TimestampFilterSchema.optional(),
  scope: RawScopeSchema.optional(),
});
export type ReadActivityQuery = z.infer<typeof ReadActivityQuerySchema>;

/**
 * One `(bucket, scope)` cell of read volume: how many memory RECORDS were read
 * in that UTC hour/day under that scope.
 *
 * Records, not calls — one `memory.list` returning 600 rows is one call and
 * 600 records, the same distinction `GET /memories/usage` draws between
 * `event_count` and `record_count`. Records is the additive figure a chart can
 * sum: the bars of a read sparkbar add up to "you read N memories".
 *
 * `scope` mirrors {@link ActivityBucketSchema}'s (migration 00058) but is
 * NULLABLE where the write series' is not: a write always happens under a
 * scope, while a read may carry none the server can resolve (a scope in a body
 * the router must not consume, or an ungrammatical one, both recorded as
 * unattributed rather than failing the call). Those rows are still counted in
 * the unfiltered series, so summing every bucket still gives the account total
 * — which is exactly why a per-scope total can be SMALLER than the account
 * total, and why a UI showing both should say so.
 */
/**
 * `read_kind` (migration 00080): `'targeted'` for a `memory.read` (one exact
 * scope+key), `'bulk'` for `memory.list`/`memory.search`/`memory.list_archived`
 * (every row a listing call returned) — `lorekit_read_activity`'s OWN narrow
 * 4-tool "read" definition, not the broader `READ_TOOL_NAMES` in
 * `usage-stats.ts`. Optional so a pre-00080 response (and any fixture that
 * predates the split) still typechecks.
 */
export const ReadKindSchema = z.enum(['targeted', 'bulk']);
export type ReadKind = z.infer<typeof ReadKindSchema>;

export const ReadActivityBucketSchema = z.object({
  bucket: z.string(),
  scope: z.string().nullable(),
  read_kind: ReadKindSchema.optional(),
  count: z.number().int().nonnegative(),
});
export type ReadActivityBucket = z.infer<typeof ReadActivityBucketSchema>;

export const ReadActivityResponseSchema = z.object({
  bucket: ActivityBucketUnitSchema,
  since: z.string(),
  until: z.string(),
  buckets: z.array(ReadActivityBucketSchema),
});
export type ReadActivityResponse = z.infer<typeof ReadActivityResponseSchema>;

/**
 * PATCH /memories/:id body.
 *
 * The origin (provenance) fields are deliberately OMITTED: they record where a
 * memory was written FROM, which is a fact about a write, not an editable
 * property of the row. Admitting them here would also bypass the shared
 * `parseOrigin` normalisation that every real write path goes through.
 *
 * `org` is omitted for a different reason: it is not a property of the row at
 * all but an ownership TRANSFER, which is role-gated and has no PATCH
 * semantics. It was previously admitted and — like `ttl_days` / `clear_ttl` —
 * copied straight into the column patch, naming a column that does not exist;
 * every such request failed. `ttl_days` / `clear_ttl` stay, and the handler now
 * translates them into `expires_at` instead of passing them through.
 *
 * `cited` is omitted for the origin fields' reason, sharpened: a citation is a
 * fact about a RUN — "these lessons shaped the work that produced this write" —
 * and a PATCH is an edit to a row that already exists, with no run behind it.
 * It is also not a column, so admitting it here would reproduce the `org` bug
 * exactly: copied into the column patch, naming something that does not exist,
 * failing every request that used it.
 *
 * The record extensions (`attributes`, `content_type`, `supersedes`) are
 * omitted for the origin fields' reason: each has write-path validation (a
 * merge, a JSON body check, a visibility check on the target) that lives in
 * `memory_write`, and a column patch would bypass it. Set them with a write.
 *
 * `expected_version` (00120) STAYS: the handler turns it into a predicate on
 * the update itself (`version = n`), so the check and the write are one
 * statement. It is not a column and is stripped from the patch.
 */
export const UpdateMemoryBodySchema = MemoryWriteSchema
  .omit({
    scope: true, key: true, created_at: true, org: true, personal: true, cited: true,
    origin_repo: true, origin_branch: true, origin_commit: true, origin_pr: true,
    attributes: true, content_type: true, supersedes: true, edit: true,
  }).partial()
  .refine((d) => Object.keys(d).some((k) => d[k as keyof typeof d] !== undefined), { message: 'PATCH body must contain at least one field' });
export type UpdateMemoryBody = z.infer<typeof UpdateMemoryBodySchema>;

export const SearchMemoriesBodySchema = z.object({
  q: z.string().optional(), scopes: z.array(RawScopeSchema).optional(),
  tags: z.array(z.string()).optional(), filter: FilterGroupSchema.optional(),
  // The changed repo paths: keep only lessons whose `@<glob>` key suffix covers
  // one, ranked most specific first, BEFORE `limit` (`lesson-paths.ts`).
  paths: z.array(z.string().min(1).max(512)).min(1).max(1000).optional(),
  per_glob_limit: z.coerce.number().int().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  cursor: z.string().optional(),
}).superRefine((d, ctx) => {
  // ONE effects layer, so `openapi/spec.ts` can still `.innerType().extend()` it.
  if (d.q === undefined && d.scopes === undefined && d.filter === undefined && d.paths === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'At least one of q, scopes, filter, or paths is required' });
  }
  if (d.paths !== undefined && d.cursor !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'cursor cannot be combined with paths: a path-scoped read is one bounded page' });
  }
  if (d.per_glob_limit !== undefined && d.paths === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'per_glob_limit needs paths' });
  }
});
export type SearchMemoriesBody = z.infer<typeof SearchMemoriesBodySchema>;

/**
 * The org that owns a memory, as embedded in a list response.
 *
 * `null` (or absent) means personal lore. The embed exists so a client can
 * render ownership without a second round trip per row — the dashboard's
 * `Personal · {org}` filter needs the org NAME, and only the row's `org_id` is
 * on `memories` itself.
 */
export const MemoryOrgSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
});
export type MemoryOrg = z.infer<typeof MemoryOrgSchema>;

export const MemoryEntrySchema = z.object({
  id: z.string().uuid(), scope: z.string(), key: z.string(), value: z.string(),
  tags: z.array(z.string()), source_agent: z.string().nullable(), trigger: z.string().nullable(),
  created_at: z.string().datetime(), updated_at: z.string().datetime(),
  expires_at: z.string().datetime().nullable(), archived_at: z.string().datetime().nullable(),
  origin_repo: z.string().nullable().optional(), origin_branch: z.string().nullable().optional(),
  origin_commit: z.string().nullable().optional(), origin_pr: z.number().nullable().optional(),
  // Taxonomy. Optional/nullable so a row written before 00056 (NULL kind/host)
  // and an older client that reads neither are both unaffected.
  kind: z.string().nullable().optional(), host: z.string().nullable().optional(),
  // Record extensions (00119). Optional so a client reading a response from a
  // pre-00119 backend is unaffected; the columns themselves are NOT NULL
  // (attributes, content_type) or nullable (supersedes).
  attributes: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  content_type: z.string().optional(),
  supersedes: z.string().uuid().nullable().optional(),
  // The record's content version (00120): 1 on create, +1 on every change to
  // value, content_type, attributes, tags or supersedes. What `expected_version`
  // compares against. Optional for a pre-00120 backend, like the fields above.
  version: z.number().int().min(1).optional(),
  // Computed on read, never stored (00120): the ids of the live records the
  // caller can see whose `supersedes` names this one. Omitted when none do.
  superseded_by: z.array(z.string().uuid()).optional(),
  // Recurrence — how many times this lesson has been written (00059). The
  // column is NOT NULL DEFAULT 1, so a live row always has >= 1; optional here
  // for the same reason kind/host are, so a client reading a response from a
  // backend deployed before 00059 is unaffected. Optional but NOT nullable,
  // unlike the neighbours above: those mirror genuinely nullable columns,
  // whereas a read of this one yields a number or omits the field entirely —
  // there is no null for the schema to admit.
  seen_count: z.number().int().optional(),
  // Consumption — how many times this memory has actually been READ back
  // (migration 00077), the read-to-write counterpart to seen_count above.
  // `read_count` is NOT NULL DEFAULT 0 at the DB level (every row has a real,
  // countable value), but optional here for the same backward-compat reason
  // as seen_count: a client reading a response from a backend deployed before
  // 00077 sees no field rather than a fabricated 0. `last_read_at` mirrors the
  // genuinely nullable column (a never-read-since-00077 memory has none).
  read_count: z.number().int().nonnegative().optional(),
  last_read_at: z.string().datetime().nullable().optional(),
  // The narrower agent-open signal (migration 00099) `unseen_days` retention
  // filtering actually keys on: set ONLY when a TARGETED read (one exact
  // scope+key, not a bulk list/search page) is attributed to the `mcp` or
  // `cli` client — never a dashboard view. Optional/nullable for the same
  // backward-compat reason as `last_read_at`: a memory nobody has
  // individually opened since this shipped (or a pre-00099 backend) has none.
  last_opened_at: z.string().datetime().nullable().optional(),
  // The COUNT behind `last_opened_at` (migration 00104), moved by the same gate
  // in the same statement so the two can never disagree. Divided by
  // `read_count` it gives PULL-THROUGH — of all the times this lesson was
  // surfaced, how often was it a deliberate fetch. That ratio is what makes two
  // lessons in different scopes comparable: a `global` lesson is delivered on
  // every session and a `branch` lesson almost never, so the raw counts rank
  // scope breadth, while the ratio cancels it. NOT NULL DEFAULT 0 in the DB;
  // optional here for the same backward-compat reason as `read_count`.
  opened_count: z.number().int().nonnegative().optional(),
  // How many times an agent explicitly CREDITED this lesson on a write
  // (migration 00107), and when it last did. This is the one counter no read
  // telemetry can produce: `opened_count` moves only on a deliberate fetch, and
  // a lesson injected at SessionStart is already in context and gets applied
  // without ever being fetched — so pull-through under-counts the dominant
  // delivery path by construction and only the agent knows the difference.
  //
  // Read it as evidence, never as a denominator. Citing is voluntary and always
  // will be, so a `0` means "nothing said so", not "never used" — the opposite
  // reading of `opened_count`'s zero, which at least covers every targeted read
  // since the counter shipped. Optional here for the same backward-compat
  // reason as `read_count`: NOT NULL DEFAULT 0 in the DB, absent from a client
  // talking to a pre-00107 backend.
  cited_count: z.number().int().nonnegative().optional(),
  last_cited_at: z.string().datetime().nullable().optional(),
  // Ownership / authorship. Optional so an older client (and the CLI's
  // RemoteStore, which reads none of them) is unaffected by the addition.
  org_id: z.string().uuid().nullable().optional(),
  org: MemoryOrgSchema.nullable().optional(),
  created_by: z.string().uuid().nullable().optional(),
  updated_by: z.string().uuid().nullable().optional(),
});
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

/**
 * The PostgREST projection every read route selects, so `GET /memories`,
 * `GET /memories/:id` and `POST /memories/search` cannot answer with different
 * shapes for the same `MemoryEntry`.
 *
 * `orgs(...)` is the to-one embed across `memories_org_id_fkey`; it resolves to
 * `null` for personal lore. {@link shapeMemoryRow} collapses it into the flat
 * `org` field the schema declares.
 */
export const MEMORY_SELECT =
  'id,scope,key,value,tags,source_agent,trigger,created_at,updated_at,expires_at,archived_at,'
  + 'origin_repo,origin_branch,origin_commit,origin_pr,kind,host,seen_count,'
  + 'attributes,content_type,supersedes,version,'
  + 'read_count,opened_count,last_read_at,last_opened_at,cited_count,last_cited_at,'
  + 'org_id,created_by,updated_by,orgs(id,name,slug)';

/**
 * Collapse a selected row's `orgs` embed into the flat `org` field.
 *
 * Total by construction: an absent embed, an explicit `null`, PostgREST's
 * array form, or a partial object all degrade to `org: null` rather than
 * throwing — a read route must never 500 because a join came back in a shape
 * this function did not expect.
 */
export function shapeMemoryRow<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  const { orgs, ...rest } = row as Record<string, unknown> & { orgs?: unknown };
  const embed = Array.isArray(orgs) ? orgs[0] : orgs;
  const org =
    embed && typeof embed === 'object'
      ? (embed as Record<string, unknown>)
      : null;
  const id = org?.['id'];
  const name = org?.['name'];
  const slug = org?.['slug'];
  return {
    ...rest,
    org:
      typeof id === 'string' && typeof name === 'string' && typeof slug === 'string'
        ? { id, name, slug }
        : null,
  };
}

/** Paginated list response for GET /memories and POST /memories/search */
export const MemoryPageResponseSchema = z.object({
  entries: z.array(MemoryEntrySchema),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  /**
   * Exact count of every row the request's filters matched, ignoring `limit`
   * — so a caller can show "12 of 128" instead of "how many happen to be
   * loaded so far". OPTIONAL: only `GET /memories` / `POST /memories/list`
   * populate it today (`lorekit_memory_list`'s `total_count` column, migration
   * 00094, a `count(*) over ()` alongside the page — one query, no second
   * round trip). `POST /memories/search` has no equivalent yet, so it is
   * absent there rather than a fabricated number.
   */
  total: z.number().int().nonnegative().optional(),
});
export type MemoryPageResponse = z.infer<typeof MemoryPageResponseSchema>;

// ── The body transport: POST /memories/list, /facets, /activity ──────────────

/**
 * How many values ONE dimension may carry in a body request.
 *
 * A safety limit, not a product limit: it is ~50x the widest filter bar the
 * Explorer has produced, and roughly 20x what the query transport could carry
 * before `ValueListSchema`'s 2048-character cap rejected the request. It exists
 * so an unbounded array cannot be used to make the server build an unbounded
 * PostgREST `in.()` operand — the reason the bound is a COUNT and not another
 * character budget is that a count is the thing a caller can reason about,
 * where "2048 characters" silently means a different number of hosts than of
 * branches.
 */
export const FILTER_VALUES_MAX = 1000;

/** How long ONE filter value may be — the `key` bound, applied to a filter. */
export const FILTER_VALUE_MAX_CHARS = 512;

/**
 * One dimension's values, as a real array.
 *
 * This is the whole point of the body transport. The query form joins the
 * values with commas into a single `ValueListSchema` string, which caps the
 * DIMENSION at 2048 characters and makes a value containing a comma
 * unreachable (`parseTagsParam` splits before anything is quoted). An array has
 * neither property: each value is bounded on its own, the dimension is bounded
 * by a count, and a comma is just a character.
 */
const DimensionValuesSchema = z
  .array(z.string().min(1).max(FILTER_VALUE_MAX_CHARS))
  .max(FILTER_VALUES_MAX);

/**
 * The dimension filters, shared verbatim by all three body routes.
 *
 * Named identically to the query params they replace — `tags`, `host`,
 * `origin_pr`, each with its `*_mode` — so the two transports are the same
 * contract in two encodings, and `handleList` / `handleListPost` can hand the
 * SAME normalised shape to the SAME predicate function (`dimensionsFromQuery` /
 * `dimensionsFromBody`). A field that existed on only one of them would be a
 * place for the two to disagree about what a filter means.
 */
const dimensionBodyFields = {
  tags: DimensionValuesSchema.optional(),
  tags_mode: TagsModeSchema.optional().default('any'),
  /** Labels the row must carry NONE of — see `ListMemoriesQuerySchema.exclude_tags`. */
  exclude_tags: DimensionValuesSchema.optional(),
  source_agent: DimensionValuesSchema.optional(),
  source_agent_mode: ScalarFilterModeSchema.optional().default('in'),
  trigger: DimensionValuesSchema.optional(),
  trigger_mode: ScalarFilterModeSchema.optional().default('in'),
  kind: DimensionValuesSchema.optional(),
  kind_mode: ScalarFilterModeSchema.optional().default('in'),
  host: DimensionValuesSchema.optional(),
  host_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_repo: DimensionValuesSchema.optional(),
  origin_repo_mode: ScalarFilterModeSchema.optional().default('in'),
  origin_branch: DimensionValuesSchema.optional(),
  origin_branch_mode: ScalarFilterModeSchema.optional().default('in'),
  /**
   * Pull-request numbers. Still tolerant of a non-numeric entry for the query
   * form's reason — the bar can be built from a hand-editable URL — so the
   * handler drops those rather than 400ing the page.
   */
  origin_pr: DimensionValuesSchema.optional(),
  origin_pr_mode: ScalarFilterModeSchema.optional().default('in'),
  owner: DimensionValuesSchema.optional(),
  owner_mode: ScalarFilterModeSchema.optional().default('in'),
} as const;

/**
 * `POST /memories/list` — the same read as `GET /memories`, over a body.
 *
 * The dashboard's Explorer sends this one. The query form remains supported and
 * unchanged for the CLI, the MCP surface and any API-token caller; it is simply
 * not a transport that scales, because a filter bar's value sets are unbounded
 * (agents invent hosts) while a URL is not.
 *
 * The non-dimension fields take their REAL JSON types — `archived` is a
 * boolean, `limit` a number — instead of the coerced strings a query string
 * forces. That is deliberate: over JSON, `"true"` is a string, and silently
 * accepting it would make the two transports disagree about what a caller sent.
 */
export const ListMemoriesBodySchema = z.object({
  scope: RawScopeSchema.optional(),
  key: z.string().min(1).max(512).optional(),
  key_prefix: z.string().min(1).max(512).optional(),
  q: z.string().min(1).max(512).optional(),
  created_since: TimestampFilterSchema.optional(),
  created_until: TimestampFilterSchema.optional(),
  ...dimensionBodyFields,
  sort: MemorySortSchema.optional().default('updated_at'),
  archived: z.boolean().optional().default(false),
  expiring_within_days: z.number().int().min(1).max(365).optional(),
  /** See {@link retentionConditionBodyFields} — same fields, real JSON types. */
  ...retentionConditionBodyFields,
  limit: z.number().int().min(1).max(100).optional().default(50),
  cursor: z.string().optional(),
});
export type ListMemoriesBody = z.infer<typeof ListMemoriesBodySchema>;

/**
 * `POST /memories/read` — batch read by `scope::key` reference (R1, R4, R6).
 *
 * Each entry in `refs` is a `scope::key` string in the SAME grammar
 * `parseMemoryRefs` (`packages/mcp-core/src/scope/scope.ts`) already parses for
 * `memory.write`'s `cited` field — there is no second reference parser. No
 * `.max()` here deliberately (D8): truncation past `MEMORY_CITED_MAX` (32) is
 * silent and enforced only by `parseMemoryRefs`, matching how an over-long
 * `cited` list already behaves, rather than a schema-level 400.
 */
export const ReadMemoriesBodySchema = z.object({
  refs: z.array(z.string()).min(1),
});
export type ReadMemoriesBody = z.infer<typeof ReadMemoriesBodySchema>;

/**
 * `POST /memories/read` response — full `MemoryEntrySchema` rows (D7: the REST
 * batch response shape is byte-identical to `GET /:id`'s, unlike MCP's leaner
 * `{scope,key,value,updated_at}` shape). `missing` names every WELL-FORMED
 * `scope::key` reference, within the first 32, that matched no lesson — a
 * malformed reference and every one past the cap are dropped by
 * `parseMemoryRefs` and appear in neither array.
 */
export const ReadMemoriesResponseSchema = z.object({
  entries: z.array(MemoryEntrySchema),
  missing: z.array(z.string()),
});
export type ReadMemoriesResponse = z.infer<typeof ReadMemoriesResponseSchema>;

/**
 * `POST /memories/facets` — the drill-down catalog, over a body.
 *
 * Mirrors `ListFacetsQuerySchema` field for field, with `facets` as an array of
 * the closed facet vocabulary rather than a comma list. An unknown NAME cannot
 * arrive here at all (the enum rejects it), where the query form tolerated one
 * and narrowed to nothing — a JSON client builds this from `MemoryFacet`, so a
 * typo is a bug worth surfacing rather than a keystroke to survive.
 */
export const ListFacetsBodySchema = z.object({
  archived: z.boolean().optional().default(false),
  facets: z.array(MemoryFacetSchema).optional(),
  scope: RawScopeSchema.optional(),
  created_since: TimestampFilterSchema.optional(),
  created_until: TimestampFilterSchema.optional(),
  ...dimensionBodyFields,
  ...retentionConditionBodyFields,
});
export type ListFacetsBody = z.infer<typeof ListFacetsBodySchema>;

/**
 * `POST /memories/pivot` — the two-dimensional facet count, over a body.
 *
 * Exists for `POST /list` and `POST /facets`' reason: the dashboard's filter bar
 * is unbounded, and a query string caps each dimension at 2048 characters. The
 * Explorer's matrix instrument reads over this form; `GET` stays supported for
 * a caller whose filters fit in a URL.
 */
export const PivotBodySchema = z.object({
  row: MemoryFacetSchema,
  col: MemoryFacetSchema,
  archived: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(PIVOT_LIMIT_MAX).optional(),
  scope: RawScopeSchema.optional(),
  created_since: TimestampFilterSchema.optional(),
  created_until: TimestampFilterSchema.optional(),
  ...dimensionBodyFields,
  ...retentionConditionBodyFields,
});
export type PivotBody = z.infer<typeof PivotBodySchema>;

/** `POST /memories/activity` — the written-volume series, over a body. */
export const ActivityBodySchema = z.object({
  bucket: ActivityBucketUnitSchema.optional().default('day'),
  since: TimestampFilterSchema.optional(),
  until: TimestampFilterSchema.optional(),
  scope: RawScopeSchema.optional(),
  ...dimensionBodyFields,
  ...retentionConditionBodyFields,
});
export type ActivityBody = z.infer<typeof ActivityBodySchema>;

/**
 * `GET /memories/read-ranking` — memories ranked by how often they have
 * actually been READ (migration 00077's `memories.read_count`), not written.
 * `hot` (default) surfaces the most-consumed lore; `cold` surfaces the
 * least-consumed — the prune-list input the `lorekit-groom` skill exists to
 * consume. REST-only (`telemetry-vocabulary.ts`'s `NON_CATALOG_OPS`): the
 * response names individual scopes, the same scope-leak surface as
 * `memory.tags`/`memory.facets`, for the same absent agent-side demand —
 * dashboard analytics, not an agent primitive.
 */
export const ReadRankingDirectionSchema = z.enum(['hot', 'cold']);
export type ReadRankingDirection = z.infer<typeof ReadRankingDirectionSchema>;
export const ReadRankingQuerySchema = z.object({
  direction: ReadRankingDirectionSchema.optional().default('hot'),
  scope: RawScopeSchema.optional(),
  // `z.coerce` because this is a QUERY schema — `validateQuery` feeds it
  // `Object.fromEntries(searchParams)`, where every value is a string. A bare
  // `z.number()` here 400s (`Expected number, received string`) on every
  // caller that passes the param at all, which is what silently blanked the
  // Insights page's Hot & Cold panel: the request never reached the RPC.
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});
export type ReadRankingQuery = z.infer<typeof ReadRankingQuerySchema>;

/**
 * One ranked row. `read_count`/`last_read_at` are the counters this ranking
 * exists to expose; `seen_count` rides along so the dashboard can show the
 * read-to-write ratio (written once and read 200 times vs. written 16 times
 * and never read) without a second round trip.
 */
export const ReadRankingEntrySchema = z.object({
  id: z.string().uuid(),
  scope: z.string(),
  key: z.string(),
  read_count: z.number().int().nonnegative(),
  last_read_at: z.string().datetime().nullable(),
  seen_count: z.number().int().optional(),
  created_at: z.string().datetime(),
});
export type ReadRankingEntry = z.infer<typeof ReadRankingEntrySchema>;

export const ReadRankingResponseSchema = z.object({
  direction: ReadRankingDirectionSchema,
  /**
   * The date counting started (migration 00077's deployment). A `cold` row
   * with `read_count: 0` means "not read SINCE this date", never "never read
   * in this memory's lifetime" — a memory created before it may have been
   * read plenty under the old, uncounted regime. Every consumer MUST render
   * this qualifier rather than the bare word "never".
   */
  counting_since: z.string().datetime(),
  entries: z.array(ReadRankingEntrySchema),
});
export type ReadRankingResponse = z.infer<typeof ReadRankingResponseSchema>;

/**
 * `GET /memories/clusters` — groups of NEAR-DUPLICATE lessons, using the same
 * Jaccard heuristic `lorekit dedupe` runs, joined to the named recurrence
 * classes and ranked as merge candidates.
 *
 * READ-ONLY, and that is the contract rather than a current limitation. The
 * compile pipeline's rule is "never auto-compile, never auto-gate": deciding
 * that N near-duplicate lessons are really one entry is a human judgment, so
 * this route surfaces and ranks the evidence and stops there. There is no
 * companion merge route, and a caller cannot ask this one to act.
 *
 * REST-only (`telemetry-vocabulary.ts`'s `NON_CATALOG_OPS`) for the reason every
 * sibling analytics read is: the response names individual scopes AND lesson
 * keys, the same scope-leak surface as `memory.tags`/`memory.facets`, and no
 * agent loop has asked to be handed its own duplicate list. An agent that wants
 * near-duplicates has `lorekit dedupe` locally.
 */
export const ClustersQuerySchema = z.object({
  scope: RawScopeSchema.optional(),
  /**
   * Jaccard similarity floor for two lessons to link.
   *
   * Floored at 0.5, not 0: below roughly half-shared-vocabulary the heuristic
   * links documents that merely discuss the same subject, which produces one
   * enormous cluster and no information. The floor is also what keeps the
   * inverted-index sweep provably equivalent to the all-pairs reference — the
   * equivalence argument needs `threshold > 0` (see
   * `clusterDuplicatesBlocked`'s docblock).
   */
  threshold: z.coerce.number().min(0.5).max(1).optional().default(0.8),
  /**
   * Summed-`seen_count` floor for a cluster to count as a merge candidate.
   *
   * `0` is legal and means "show me every near-duplicate group regardless of
   * recurrence" — useful for browsing, whereas the default 3 is the
   * "this keeps happening" threshold the self-improvement loop documents. A
   * cluster whose member declares a non-`active` status qualifies either way.
   */
  min_seen_count: z.coerce.number().int().min(0).max(1000).optional().default(3),
  // `z.coerce` for the `ReadRankingQuerySchema` reason — `validateQuery` feeds
  // every value in as a string, so a bare `z.number()` 400s on any caller that
  // passes the param at all.
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});
export type ClustersQuery = z.infer<typeof ClustersQuerySchema>;

/**
 * One member of a cluster.
 *
 * `hook` rather than the full body, for the `GET /memories/relevant` reason: the
 * point of the route is deciding WHICH lessons deserve attention, and returning
 * the full text of every member of every cluster would spend the context it
 * just saved. Fetch a body with `GET /:id` or `memory.read` — which is what the
 * dashboard's detail sheet does when a member is opened.
 */
export const ClusterMemberSchema = z.object({
  scope: z.string(),
  key: z.string(),
  /** First meaningful line of the lesson. */
  hook: z.string(),
  seen_count: z.number().int().nonnegative().nullable(),
  updated_at: z.string().datetime().nullable(),
  /**
   * `status` as the lesson itself declares it, when it declares one: a
   * `status::<value>` TAG — the canonical home, per the `lorekit-setup` skill —
   * falling back to a legacy `<!-- meta: … status=… -->` body comment, with the
   * tag winning when both are present. That is the same resolution `isCandidate`
   * ranks on, so a member cannot be reported `null` on the strength of a status
   * it was selected for.
   *
   * Reported verbatim and NOT validated against a vocabulary — none is defined
   * anywhere in this codebase, and inventing one here would be the
   * classification step the read-only boundary above exists to prevent.
   */
  status: z.string().nullable(),
});
export type ClusterMember = z.infer<typeof ClusterMemberSchema>;

/** The named recurrence class a cluster resolved to, when it resolved to one. */
export const RecurrenceClassSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The member keys that resolved. */
  matched: z.array(z.string()),
  /**
   * True ONLY when every member resolves to this one class — the case where
   * merging under its canonical key loses no stragglers. A mixed match still
   * reports the majority class, so a consumer MUST read `pure` before
   * presenting the class as a complete account of the cluster.
   */
  pure: z.boolean(),
});
export type RecurrenceClass = z.infer<typeof RecurrenceClassSchema>;

export const DuplicateClusterSchema = z.object({
  size: z.number().int().min(2),
  /** Summed `seen_count` × distinct scopes — recurrence weighted by spread. */
  score: z.number().nonnegative(),
  /**
   * The WEAKEST and STRONGEST of the pairs that LINKED this cluster — how tight
   * it is. Both are `>= threshold` by construction, because a weaker pair never
   * links. Note the asymmetry that follows: clusters form transitively, so two
   * members can be less alike than `min_similarity` suggests (A–B and B–C both
   * cleared the bar; A–C was never required to). Present the range as the
   * evidence for the grouping, never as a floor on every pair inside it.
   */
  min_similarity: z.number().min(0).max(1),
  max_similarity: z.number().min(0).max(1),
  recurrence_class: RecurrenceClassSchema.nullable(),
  members: z.array(ClusterMemberSchema),
});
export type DuplicateCluster = z.infer<typeof DuplicateClusterSchema>;

export const ClustersResponseSchema = z.object({
  threshold: z.number(),
  /**
   * How many rows were fetched before clustering. SATURATES at
   * {@link ClustersResponse.candidate_limit}, so a value equal to it means "at
   * least that many", never "exactly that many" — and a cluster whose members
   * fall outside that recency window is not reported at all.
   */
  candidates: z.number().int().nonnegative(),
  /**
   * The server's candidate cap — the size of the `updated_at desc` window the
   * clustering ran over.
   *
   * Reported so a caller can DETECT the saturation above (`candidates ===
   * candidate_limit`) instead of hardcoding a number that lives in the handler.
   * Without it, an empty `clusters` array is ambiguous between "you have no
   * near-duplicates" and "the window did not reach them" — and a UI that renders
   * the first when the second is true tells the reader something false.
   */
  candidate_limit: z.number().int().positive(),
  clusters: z.array(DuplicateClusterSchema),
});
export type ClustersResponse = z.infer<typeof ClustersResponseSchema>;

/**
 * `GET /memories/utility` — every active lesson placed on the delivered ×
 * chosen grid, plus what the delivered half is costing in context.
 *
 * WHY THIS ROUTE EXISTS. Its predecessor (`/read-ranking`, the Insights page's
 * "Hot & cold lore") ranks by `read_count` alone, and 99.80% of recorded reads
 * are bulk ride-alongs in a `memory.list`/`memory.search` page. So the ranking
 * is really SCOPE BREADTH: a `global` lesson is delivered on every session and
 * a `branch` lesson almost never, whatever either is worth, and the "cold" end
 * of that list — the prune list — is populated by narrow scopes rather than by
 * unused lore. Dividing by the deliveries cancels the confound, which is what
 * this route reports instead.
 *
 * REST-only (`telemetry-vocabulary.ts`'s `NON_CATALOG_OPS`), the tenth such
 * read, for the same two reasons as its nine siblings: the response names
 * individual scopes and keys (a scope-leak surface), and it is a chart, not an
 * agent primitive. An agent that wants the same prune list already has one —
 * `memory.list` with `max_opened_count => 0` (migration 00105) selects the
 * noise-tax and dormant quadrants directly, over the WHOLE scope rather than
 * this route's ranked page.
 */
export const LessonUtilitySchema = z.enum([
  'load-bearing',
  'specialist',
  'noise-tax',
  'dormant',
  'unproven',
]);
export type LessonUtilityName = z.infer<typeof LessonUtilitySchema>;

/**
 * The four numbers that place a lesson on the grid — the SINGLE origin, shared
 * by the SQL that counts the quadrants and the TypeScript that renders one
 * lesson's chip.
 *
 * They live here, not in either consumer, because the two must agree: a chip
 * saying "Noise tax" on a row the grid counted as "Dormant" is worse than
 * either verdict alone. The edge handler reads these and PASSES them to
 * `lorekit_memory_utility_*` as parameters, so no threshold is hardcoded in
 * SQL — the same reasoning as `lorekit_get_limit` for the abuse guardrails.
 * `packages/web/src/lib/lesson-utility.ts` re-exports them for the client.
 *
 * Every value is a starting calibration measured against a real store, not a
 * derived constant. Tuning one is an edit here and nowhere else.
 */
export const LESSON_UTILITY_THRESHOLDS = {
  /**
   * Deliveries below which a rate is noise. Two opens out of three deliveries
   * is 67% and means nothing; the same 67% over three hundred is a fact.
   */
  minDeliveries: 10,
  /**
   * A lesson younger than this has not had a fair chance to be chosen, however
   * many times it has been delivered. Matches the shortest retention window the
   * grooming UI offers, so "too new to judge" here and "too new to prune" there
   * cannot disagree.
   */
  minAgeDays: 7,
  /**
   * The pull-through (`opened_count / read_count`) at or above which a lesson
   * counts as CHOSEN. An order of magnitude above the measured store-wide
   * baseline of 0.20%, so clearing it means the lesson is being picked out
   * deliberately rather than riding the average.
   */
  chosenPullThrough: 0.02,
  /**
   * Deliveries at or above which a lesson counts as BROAD REACH — roughly a
   * lesson riding along in every session for a month, the point at which what
   * it costs in context stops being rounding error.
   */
  broadReachDeliveries: 100,
} as const;

/**
 * Characters per token, for the delivered-context estimate.
 *
 * A deliberate ROUGH constant, not a tokenizer: the point of the cost line is
 * an order of magnitude ("600M tokens delivered this month"), and shipping a
 * real BPE tokenizer into an edge function to sharpen a headline nobody acts
 * on to the digit would be the wrong trade. Every surface that renders a token
 * figure derived from it must say "estimated".
 */
export const CHARS_PER_TOKEN_ESTIMATE = 4;

export const UtilityQuerySchema = z.object({
  /** Which quadrant's rows to return. Omit for the census and cost alone. */
  quadrant: LessonUtilitySchema.optional(),
  scope: RawScopeSchema.optional(),
  /** The window for the COST figures only — the census is all-time. ISO 8601. */
  since: z.string().datetime().optional(),
  until: z.string().datetime().optional(),
  // `z.coerce` for the `ReadRankingQuerySchema` reason — `validateQuery` feeds
  // this `Object.fromEntries(searchParams)`, where every value is a string.
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});
export type UtilityQuery = z.infer<typeof UtilityQuerySchema>;

/** One lesson on the grid, carrying the counters its verdict was derived from. */
export const UtilityEntrySchema = z.object({
  id: z.string().uuid(),
  scope: z.string(),
  key: z.string(),
  /** `read_count` — every read, bulk ride-alongs included. The denominator. */
  read_count: z.number().int().nonnegative(),
  /** `opened_count` — deliberate agent fetches only (00104). The numerator. */
  opened_count: z.number().int().nonnegative(),
  last_opened_at: z.string().datetime().nullable(),
  created_at: z.string().datetime(),
});
export type UtilityEntry = z.infer<typeof UtilityEntrySchema>;

/** How many active lessons sit in each quadrant, account-wide and all-time. */
export const UtilityCensusSchema = z.object({
  'load-bearing': z.number().int().nonnegative(),
  specialist: z.number().int().nonnegative(),
  'noise-tax': z.number().int().nonnegative(),
  dormant: z.number().int().nonnegative(),
  unproven: z.number().int().nonnegative(),
});
export type UtilityCensus = z.infer<typeof UtilityCensusSchema>;

/**
 * What lore delivery cost over the requested window, and how much of it was
 * ever deliberately fetched.
 *
 * Windowed over `memory_read_daily` — deliberately a DIFFERENT source from the
 * census above, which reads the lifetime counters on `memories`. The two
 * answer different questions ("what is it costing me right now" vs "where does
 * each lesson sit"), and each surface that renders one must caption its own
 * window rather than implying a shared one.
 */
export const UtilityCostSchema = z.object({
  delivered_reads: z.number().int().nonnegative(),
  chosen_reads: z.number().int().nonnegative(),
  /** ESTIMATED from `CHARS_PER_TOKEN_ESTIMATE`, never tokenized. Say so when rendering. */
  delivered_tokens: z.number().int().nonnegative(),
  chosen_tokens: z.number().int().nonnegative(),
});
export type UtilityCost = z.infer<typeof UtilityCostSchema>;

export const UtilityResponseSchema = z.object({
  /** Echoed so a client renders the grid the server actually counted with. */
  thresholds: z.object({
    min_deliveries: z.number().int().nonnegative(),
    min_age_days: z.number().int().nonnegative(),
    chosen_pull_through: z.number(),
    broad_reach_deliveries: z.number().int().nonnegative(),
  }),
  /**
   * The date read counting started. A `0` here means "not delivered since this
   * date", never "never delivered" — the same qualifier
   * `ReadRankingResponse.counting_since` carries, for the same reason.
   */
  counting_since: z.string().datetime(),
  census: UtilityCensusSchema,
  cost: UtilityCostSchema,
  /** The window the COST covers. Null `since` means all recorded history. */
  window: z.object({
    since: z.string().datetime().nullable(),
    until: z.string().datetime().nullable(),
  }),
  /** The requested quadrant, and its rows. Empty when no quadrant was asked for. */
  quadrant: LessonUtilitySchema.nullable(),
  entries: z.array(UtilityEntrySchema),
});
export type UtilityResponse = z.infer<typeof UtilityResponseSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Memory graph — `GET /memories/:id/neighbours` and `GET /memories/graph`
// (migration 00122). REST-only dashboard analytics: see `memory.neighbours` /
// `memory.graph` in `telemetry-vocabulary.ts`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How two lessons are connected.
 *
 * - `co_cited`      — credited in the same run (shared `correlation_id`).
 * - `cited_by`      — a retrospective that credited this lesson.
 * - `cites`         — a lesson this one (as a retrospective) credited.
 * - `supersedes` / `superseded_by` — explicit lineage (00119).
 * - `duplicate`     — near-duplicate wording, from the clustering that powers
 *                     `GET /memories/clusters`. Computed in the handler, not SQL.
 */
export const MemoryEdgeKindSchema = z.enum([
  'co_cited', 'cited_by', 'cites', 'supersedes', 'superseded_by', 'duplicate',
]);
export type MemoryEdgeKind = z.infer<typeof MemoryEdgeKindSchema>;

export const MemoryNeighbourSchema = z.object({
  kind: MemoryEdgeKindSchema,
  id: z.string().uuid(),
  scope: z.string(),
  key: z.string(),
  /** Distinct shared runs (`co_cited`), citations (`cites`/`cited_by`), similarity ×100 (`duplicate`), 1 for lineage. */
  weight: z.number().int().nonnegative(),
  last_at: z.string().datetime().nullable(),
});
export type MemoryNeighbour = z.infer<typeof MemoryNeighbourSchema>;

/** A run this lesson was credited in. `correlation_id` MAY embed a repo/PR identifier. */
export const MemoryRunRefSchema = z.object({
  correlation_id: z.string(),
  session_kind: z.string().nullable(),
  last_at: z.string().datetime().nullable(),
  /** How many times the lesson was credited in the run. */
  cited_count: z.number().int().nonnegative(),
});
export type MemoryRunRef = z.infer<typeof MemoryRunRefSchema>;

export const NeighboursQuerySchema = z.object({
  // `z.coerce` for the `ReadRankingQuerySchema` reason: query values arrive as strings.
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});
export type NeighboursQuery = z.infer<typeof NeighboursQuerySchema>;

export const NeighboursResponseSchema = z.object({
  id: z.string().uuid(),
  neighbours: z.array(MemoryNeighbourSchema),
  runs: z.array(MemoryRunRefSchema),
});
export type NeighboursResponse = z.infer<typeof NeighboursResponseSchema>;

export const MemoryGraphQuerySchema = z.object({
  scope: RawScopeSchema.optional(),
  /** Minimum distinct shared runs for an edge to appear. */
  min_weight: z.coerce.number().int().min(1).max(50).optional().default(1),
  limit_nodes: z.coerce.number().int().min(10).max(300).optional().default(150),
  /** Only co-usage from this instant on. ISO 8601. */
  since: z.string().datetime().optional(),
});
export type MemoryGraphQuery = z.infer<typeof MemoryGraphQuerySchema>;

export const MemoryGraphNodeSchema = z.object({
  id: z.string().uuid(),
  scope: z.string(),
  key: z.string(),
  read_count: z.number().int().nonnegative(),
  opened_count: z.number().int().nonnegative(),
  cited_count: z.number().int().nonnegative(),
  /** Co-cited neighbours. 0 for an orphan. */
  degree: z.number().int().nonnegative(),
  /** Read but never opened or credited, and connected to nothing. */
  orphan: z.boolean(),
});
export type MemoryGraphNode = z.infer<typeof MemoryGraphNodeSchema>;

export const MemoryGraphEdgeSchema = z.object({
  source: z.string().uuid(),
  target: z.string().uuid(),
  /** Distinct runs the two lessons were credited in together. */
  weight: z.number().int().positive(),
  last_at: z.string().datetime().nullable(),
});
export type MemoryGraphEdge = z.infer<typeof MemoryGraphEdgeSchema>;

export const MemoryGraphResponseSchema = z.object({
  nodes: z.array(MemoryGraphNodeSchema),
  edges: z.array(MemoryGraphEdgeSchema),
  /** True when more lessons were connected than `limit_nodes` returned. */
  truncated: z.boolean(),
  /**
   * Every orphan (read, never opened, never credited, in no pair) the viewer
   * has — the `nodes` list carries at most 40 of them, so this is the figure to
   * print, not `nodes.filter(orphan).length`.
   */
  orphan_total: z.number().int().nonnegative(),
});
export type MemoryGraphResponse = z.infer<typeof MemoryGraphResponseSchema>;
