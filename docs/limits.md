# Limits & Rate Limiting

LoreKit ships two abuse guardrails so any single account can't exhaust storage
or saturate the MCP endpoint: a per-user cap on stored (active) memories, and
a per-user request rate limit. Both are plan-driven and per-user overridable —
laying the groundwork for a future paid tier without any billing logic built now.

## Plans

Plans live in the `plans` table (`supabase/migrations/00032_plans.sql`). The
only plan right now is **free**:

| Plan | Max memories | Requests/min |
|------|-------------|-------------|
| free | **5,000**   | 120         |

A user's plan is tracked in `user_plans` (one row per user; absent = free). A
`user_limits` row overrides any plan ceiling — useful for per-user capacity
adjustments without plan promotion.

## Memory cap

Each free-plan user can store up to **5,000 active memories**. "Active" means
not archived (`archived_at IS NULL`) — archiving a memory frees cap headroom
immediately.

The cap is enforced **at the database level** by a `BEFORE INSERT` trigger
(`enforce_memory_cap()`, see `supabase/migrations/00004_limits.sql` and
`00032_plans.sql`), not only in application code. This makes it authoritative
regardless of which client inserts the row (the Deno edge function or any
future direct DB access).

- Re-writing an existing `(scope, key)` (an upsert `UPDATE`) never counts
  against the cap — only genuinely **new** rows go through the trigger.
- Service-role / CI writes (`user_id IS NULL`) are exempt.

When a write would exceed the cap, the DB raises a custom error (SQLSTATE
`LK001`), which the app layer translates into an actionable MCP error
(`memory_cap`) telling the caller their limit and plan, and how to raise it:

> "You've reached the free-plan limit of 5000 stored memories. Archive or
> delete unused memories, or upgrade your plan — see
> https://lorekit.io (or contact support) to increase it."

### Reading your headroom before you hit it

`GET /memories/quota` (REST), `memory.quota` (MCP) and `lorekit quota` (CLI)
all answer `{ plan, personal: { count, limit, remaining }, org_count, total }`
from `lorekit_memory_count` (00047), shaped by the pure `memoryQuotaFromRow`
(`packages/mcp-core/src/limits/memory-quota.ts`). `personal` is exactly the
pair the trigger above enforces — personal active rows against the personal
limit — so `remaining` is the number of new personal writes left. Org-owned
rows count against each org's own cap (`00018_org_limits.sql`), so they are
reported as `org_count` beside it and never subtracted. A token narrowed to
`personal` or to selected orgs gets `org_count` and `total` recounted over only
the orgs it reaches (`quotaForKey`, same file, applying `effectiveOrgIds`); the
personal pair is never narrowed, because the cap is account-wide. A service-role
caller has no user and is refused. Per-org quotas are not reported yet.

### The cap is also a WRITE-COST parameter

Raising it is not free, and not for the reason you would expect. The trigger
does this on **every** insert:

```sql
select count(*) into v_count
  from memories
 where user_id = new.user_id
   and archived_at is null;
```

So enforcement is **O(rows that user already has)**, paid per write. And no
index covers that predicate on the personal branch:

| Index | Definition | Serves the count? |
|-------|-----------|-------------------|
| `memories_archived_at_idx` | `(archived_at) WHERE archived_at IS NOT NULL` | No — the **inverse** predicate |
| `memories_org_id_active_idx` | `(org_id) WHERE archived_at IS NULL` | Only the **org** branch |
| `memories_user_idx` | `(user_id)` | Partially — then a heap filter per row |

`00035_memory_count.sql`'s comment ("reuses `memories_user_idx` + the
`archived_at IS NULL` partial index") reads as more reassuring than it is: the
only active partial index is org-keyed. `lorekit_memory_count()` pays the same
cost on every `/settings/plan` page load.

**Measured** by `supabase/tests/row-scaling-sweep.sql` on PostgreSQL 16 (local
hardware — read the shape, not the milliseconds):

| Focal-user rows | `cap_count` p50 | `insert` p50 (trigger ON) | `insert` p50 (trigger OFF) |
|---|---|---|---|
| 1,000 | 0.25 ms | 0.49 ms | 0.17 ms |
| 5,000 | 0.99 ms | 1.27 ms | 0.15 ms |
| 25,000 | 4.76 ms | 5.07 ms | 0.14 ms |
| 100,000 | **43.6 ms** | **43.6 ms** | 0.15 ms |

Three conclusions, and one prediction that turned out **wrong**:

1. **The cap trigger is essentially the entire write cost** once a user has any
   volume. At 100k rows an insert takes 43.6 ms, of which ~43.6 ms is the count.
2. **Index maintenance is flat** — `insert (trigger OFF)` does not move across a
   100× row increase, despite 21 indexes on `memories` including three GIN
   (`fts`, `key_trgm`, `value_trgm`). The predicted GIN write amplification is
   not there at this scale. (`memories_value_trgm_idx` is still the largest
   index by far — ~56 % of all index bytes — but its *maintenance* cost per row
   is constant.) *Superseded for read counters:* that sweep ran with the trigger
   off and one write at a time. Bulk read-counter updates touch whole pages, are
   mostly not HOT, and then write ~1,400 trigram keys per 1.5 KB `value`; 00129
   drops `memories_value_trgm_idx` (never scanned, 123 MB for ~9 MB of text).
3. **Reads are fine.** FTS 1.1×, keyset 2.8×, point read 3.3×, scope list 0.7×
   across the same 100× growth.

The **org branch is the control, and it is flat**: 0.012 ms → 0.039 ms, an
`Index Only Scan` touching 2 buffers, because it has its partial index. That is
what makes the missing personal index the cause rather than table size.

The plan on the personal branch varies with selectivity — `Seq Scan` when the
user dominates the table, `Bitmap Heap Scan` or `Index Scan` when diluted — but
the **shape is O(rows-per-user) either way**.

**So: 5000 is a defensible ceiling as it stands** (≈1 ms of enforcement per
write), and the cheap fix before raising it is one index:

```sql
create index memories_user_active_idx on memories (user_id) where archived_at is null;
```

Bounding the scan is a second option (`select count(*) from (select 1 from
memories where … limit v_limit)`), which stops counting at the ceiling instead
of scanning everything. Re-run the sweep after either to confirm the plan
becomes an `Index Only Scan` before moving the number.

Run it with `pnpm nx sweep supabase`. The experiment itself — runbook, flags,
what it isolates and what it does not — is in
[benchmarking.md](./benchmarking.md); the telemetry each run emits is in
[otel.md](./otel.md#the-row-scaling-sweep).

## Rate limiting

Each user is limited to **120 requests per minute** by default, across every
MCP method (not just writes — read-heavy sieges are throttled too).

Rate limiting is a **Postgres-backed fixed-window counter**
(`lorekit_check_rate_limit()` RPC) — not in-memory — because edge function
isolates are stateless and short-lived; an in-memory counter would only ever
see one instance's traffic. The RPC atomically increments a tiny
`(user_id, window_start)` counter row and returns whether the request is
allowed plus how long until the next window opens.

The transport layer (the Deno edge function's `index.ts`) calls this check
immediately after auth resolves and before dispatching the request. A blocked
request receives:

```
HTTP 429 Too Many Requests
Retry-After: <seconds>
```

with a JSON-RPC body describing the limit and how to raise it. Service-role
(CI/internal) requests are exempt.

**Fail-open on RPC error:** if the rate-limit check itself errors (a DB
blip), the request is allowed through rather than returning a 500 — the
memory cap still protects storage during an outage.

**Counter cleanup:** every request writes a `(user_id, window_start)` row, but
only the current window is ever read. `lorekit_purge_rate_limit_counters()`
hard-deletes windows older than an hour and is scheduled every 15 minutes via
pg_cron (when the extension is available), so the counter table and its index
stay small. Without pg_cron, drive the function from an external scheduler.
The table is `UNLOGGED` (00124): it is written on every request, so skipping
the WAL saves Disk IO, and a crash only restarts the current one-minute window.

## Config source & per-user overrides

Both guardrails read their limits through a single function,
`lorekit_get_limit(user_id, key)`, which resolves:

```
user_limits override  →  plan default (user_plans → plans)  →  lorekit_default_limit('free')
```

- `plans` table — the canonical per-plan limits (seeded by `00032_plans.sql`).
  Adding a new paid tier is a single INSERT. No numeric limit is hardcoded in
  app code.
- `user_plans` — tracks which plan each user is on (absent = free).
- `user_limits` — a per-user override table. An absent row (or a `null`
  column) means the user is on their plan's default.

**Raising a user's limit today** is a one-row upsert:

```sql
insert into user_limits (user_id, max_memories, requests_per_minute)
values ('<user-uuid>', 5000, 600)
on conflict (user_id) do update
  set max_memories = excluded.max_memories,
      requests_per_minute = excluded.requests_per_minute,
      updated_at = now();
```

There is no admin UI for this yet — it's deliberately deferred until a paid
tier is built. The schema already supports it: a future billing integration
only needs to write to `user_limits`.

**Audit trail exception:** every other sensitive action in LoreKit (API-key
create/revoke, webhook-secret create/rotate, memory create/update/archive/
restore/delete) is recorded in `audit_log` by an explicit app-layer call —
see `packages/mcp-core/src/audit/audit.ts` and CLAUDE.md's "Key decisions". Because
no app-layer code path writes `user_limits` today, that one table is audited
by a DB trigger instead (`audit_user_limits()`, in
`supabase/migrations/00010_audit_log.sql`), which fires on every insert,
update, or delete and records a `limit.override` row. This is a deliberate,
narrowly-scoped exception to the app-layer capture rule — if an admin UI or
server action for `user_limits` is ever built, instrument that call site
directly rather than relying solely on the trigger.

## Historical headroom: `usage_events.memory_count`

`lorekit_memory_count()` above answers "how full is this account **right
now**" — a live `count(*)`. A second, independent question — "how full **was**
it over a window" — comes from a column that already existed for months
without an endpoint: `usage_events.memory_count` (migration 00034) is stamped
on every **write** event with the active memory count at that moment, so the
table already carries a free historical trend.

Migration 00081 (`lorekit_usage_memory_count_peak`) surfaces the highest
snapshot in a window, returned as `GET /memories/usage`'s
`summary.peak_memory_count` — `null` when the window has no write events, or
for a service-role caller with no target user, **never** a fabricated `0`.
It is a separate scalar RPC rather than a column on `lorekit_usage_stats`'s
grouped rows: a per-event snapshot has no sensible sum or mean across a
`(tool_name, outcome, scope_type, client, kind, host)` group.

It carries **no limit of its own** — pair it with `lorekit_get_limit`/
`lorekit_memory_count`'s existing reading client-side, per the "no numeric
limit hardcoded in app code" rule two sections up. `/settings/plan` renders
it as a small caption ("Peaked at N memories in the last 30 days") beside
the existing live `PlanUsageBar`, not as a replacement for it.

## Where the code lives

| Concern | Deno edge function (production) | Tested/shared logic |
|---|---|---|
| Config + enforcement | — (DB-side) | `supabase/migrations/00004_limits.sql` |
| Cap error translation | `supabase/functions/mcp/limits.ts` → wired in `tools.ts` (`toolWrite`) | `packages/mcp-core/src/limits/limits.ts` (`LimitError`, `translateCapError`) |
| Rate-limit check + 429 | `supabase/functions/mcp/index.ts` (post-`resolveAuth`) | `packages/mcp-core/src/limits/limits.ts` (`checkRateLimit`) |
| MCP error mapping | `supabase/functions/mcp/mcp-handler.ts` (distinct JSON-RPC code) | `LimitError.code` |

The Deno module is a **self-contained mirror** of `packages/mcp-core/src/limits/limits.ts`
(same convention as `_shared/scope/scope.ts` mirroring `mcp-core`'s scope validator)
— the edge function has no cross-package imports. Keep the two in sync when
either changes.

## Data retention

Three append-only tables grow with traffic and are not capped per user. The free
Supabase tier caps the whole database at 500 MB, so each has a retention, and
each retention is the **longest window a shipped reader actually queries**, never
shorter. A purge that drops rows a dashboard, API or CLI reader still asks for
makes a number disagree with the window its caption names.

| Table | Retention | Purge | Longest reader window (why) |
|-------|-----------|-------|------------------------------|
| `usage_events` | 90 days | `lorekit_purge_old_usage_events()`, daily 02:00 UTC (`lorekit-purge-old-usage-events`) | Insights' longest preset is 90d, and its delta reads the equal-length window before it, so shipped readers reach back 180 days; the Explorer's custom range has no ceiling. 90 days is the floor, and it is not raised to 180 because that doubles the table. |
| `memory_read_daily` | 35 days | `lorekit_purge_old_memory_read_daily()`, daily 02:15 UTC (`lorekit-purge-old-memory-read-daily`, 00132) | One reader, `lorekit_memory_delivery_cost`, called with a 30-day `since` at day grain: it can read back to today - 31. 35 days adds four days of slack. |
| `audit_log` | none | none | Its default dashboard view is "All time" and it is documented as an append-only record (`docs/architecture.md`, 00010). No documented requirement permits deleting it, so it is left alone. |

`lorekit_schedule_maintenance()` (00130, extended by 00132) schedules these jobs
and the rate-limit counter reaper; it is idempotent and does nothing without
`pg_cron`. Changing a retention means checking every reader window first: raise
`COST_WINDOW_DAYS` (`packages/web/src/lib/lore-cost.ts`) or add a longer
Insights preset and the matching retention must move with it.

Deleting rows does not shrink the database file by itself: dead space is only
reused by later inserts, and the free-tier gauge counts `pg_database_size`.
Migration 00132 therefore rewrites `memory_read_daily` for its one-time backlog
delete: it copies the rows it keeps, truncates the table and re-inserts them. A
`DELETE` followed by `CLUSTER` in the same transaction would not shrink the file,
because the tuples that transaction just deleted still count as recently dead. The
daily purges after that keep the table at a steady size, so no further rewrite is
needed.

Counters on `memories` (`read_count`, `opened_count`, `last_read_at`) are
lifetime values, independent of `memory_read_daily`. Purging the rollup never
changes them, and the lore-utility census and per-lesson chips read only them.
