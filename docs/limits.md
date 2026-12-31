# Limits & Rate Limiting

LoreKit ships three abuse guardrails so any single account can't exhaust storage
or saturate the API: a per-user cap on stored (active) memories, a per-user
request rate limit, and a per-API-token request budget (a per-minute and a
per-day window). All are plan-driven and per-user overridable — laying the
groundwork for a future paid tier without any billing logic built now.

## Plans

Plans live in the `plans` table (`supabase/migrations/00032_plans.sql`). The
only plan right now is **free**:

| Plan | Max memories | Requests/min (user) | Requests/min (per API token) | Requests/day (per API token) |
|------|-------------|---------------------|------------------------------|------------------------------|
| free | **5,000**   | 600                 | 300                          | 10,000                       |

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

Each user is limited to **600 requests per minute** by default, across every
MCP method (not just writes — read-heavy sieges are throttled too). One API token
stops at 300 of them ([per-token limits](#per-token-limits)).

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

## Per-token limits

One API token is limited to **300 requests a minute and 10,000 a day** on the free
plan, counted **per token** (`api_tokens.id`) on the REST functions and the MCP
server alike. A request over either window gets:

```
HTTP 429 Too Many Requests
Retry-After: <seconds to the end of the window that refused it>
```

The REST body keeps `code: "rate_limited"` (so `usage_events` records it as a
`rate_limited` outcome like every other 429) and adds `limit_scope: "token"`,
`window` (`minute` or `day`) and `limit`; its `error` text names the window, the
limit, when to retry and how to raise it. MCP answers the same 429 with a
JSON-RPC `-32029` error carrying that text. Only an `api_key` request has a token
id: JWT sessions (the dashboard), service-role callers and BYOD adapters are never
limited this way, and the per-user limits above are unchanged.

### Why this exists, and why a daily cap

The hosted project went over its free-tier edge-invocation quota (~594k a month
against 500k). One token, a read-only MCP client polling `GET /memories`, made
about 18,000 calls a day, 98% of all usage. The per-user limit never touched it:
**REST reads did not call the limiter at all** (only the MCP transport, `POST
/memories` and the purge routes did), and one account's tokens share one
per-user budget anyway.

The first per-token limits (00133) were grounded in what clients
did, from `usage_events` over 30 days and the `auth.token_id` span attribute (#787):

| Who | Per minute | Per day |
|-----|------------|---------|
| The runaway token (Dash0, `auth.token_id`, last 9 h) | ~8–16 average, bursts of 38–42 | ~18,000 (Supabase's own invocation count) |
| The owner's account, REST `api` client, 30 days, runaway token included | p99 30, max 164 | median 1,549, max 19,040 |
| The owner's account, `mcp` and `cli` clients | max 120 and 475 (one CLI bulk run) | max 3,732 and 2,192 |
| Every other account, per client | max 73 (one CLI bulk push) and 41 (MCP) | max 1,948 (that bulk push), otherwise 483 |

**A per-minute window alone cannot stop this client.** Its average is a tenth of
the old 120/min per-user limit, and any per-minute number low enough to catch it
would refuse the legitimate bursts above. What separates it is its **daily
volume**: about five times the largest legitimate account-day.

Those limits then refused fair use. A shared read-only token, one public MCP
client's built-in knowledge, spent its 5,000 requests by about midday UTC on most
days of 24–30 December, and each of that client's users got 429s until 00:00. The
old per-user 120/min also sat below the old per-token 240/min, so on MCP a token could
never reach its own limit. 00137 raises the free defaults:

- **600 a minute per user** (was 120): two tokens at full speed. The account
  ceiling is above the one measured CLI bulk run (475/min), but a single token
  still stops at 300/min.
- **300 a minute per token** (was 240): a runaway-loop guard. The requests it
  lets through take at most half of the account's minute, but requests refused
  over MCP count toward that minute too, so a token that keeps sending more than
  600 a minute also gets the account's other MCP requests refused.
- **10,000 a day per token** (was 5,000): about 3× the largest day of any account
  but the runaway one (3,364 over 30 days). One token can then reach ~300k
  invocations a month, against a free-tier quota of 500k for the whole project,
  so give a heavier token a higher limit per owner (below), not by plan.

### Rolling back 00133

`supabase/rollbacks/00133_token_rate_limits.down.sql` undoes the migration by hand
(it is not in `supabase/migrations/`, so `db push` never applies it): it restores
the `(user_id, window_start)` primary key, drops `window_seconds`, the new
`plans` / `user_limits` columns and `lorekit_check_token_rate_limit`, and puts the
five redefined functions back. Revert the edge code first; until then the check
fails open. The per-token counters and any `token_requests_per_*` overrides are
lost. It was checked to restore the exact pre-00133 schema on PostgreSQL 16 and to
be safe to run twice.

### Costs and limits of the design

- **A refused request is still an edge invocation.** The 429 saves database work
  and tells a well-behaved client when to come back; it cannot reduce the
  invocation count of a client that ignores `Retry-After` and keeps polling.
  Cutting invocations at the source needs the client to poll less (or cache), or
  the token to be revoked.
- **A spent daily budget locks that token out until 00:00 UTC**, up to 24 hours,
  with no partial relief. A legitimate heavy token needs a higher limit set for
  its owner (below), not patience.
- **A large `lorekit migrate --to remote` can exceed the daily budget.** It sends
  a read and a write per lesson, so roughly 5,000 lessons use a day's 10,000. The
  CLI stops retrying once the server's `Retry-After` exceeds its 60 s cap. Its
  closing message then blames an unavailable destination; the daily 429 above it
  is the real cause. A re-run the next UTC day (or after a `user_limits` raise)
  picks up where it left off.
- **Fixed windows**, like the per-user limit: a client can spend two windows'
  worth across a boundary.
- **The override is per user, not per token**: it applies to each of that user's
  tokens. A per-token override is not built.
- **REST reads are still not covered by the per-user limit.** Only the token
  check was added to them; a JWT session (the dashboard) has no per-request limit
  on reads.
- A request the minute window refused does not spend the day's budget, and an
  error in the check itself **fails open**, like the per-user check.

**Counter storage.** The check reuses `rate_limit_counters`, keyed by the token
id in its `user_id` column (both are random uuids, no foreign key) with the window
length in `window_seconds` (00133 widened the primary key so a 00:00 minute row
and the day row are two rows). `lorekit_purge_rate_limit_counters()` now keeps a
row until its *window* has been over for an hour, so an open daily window
survives the 15-minute purge.

## Config source & per-user overrides

Every guardrail reads its limits through a single function,
`lorekit_get_limit(user_id, key)` (keys `max_memories`, `requests_per_minute`,
`token_requests_per_minute`, `token_requests_per_day`), which resolves:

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
values ('<user-uuid>', 5000, 1200)
on conflict (user_id) do update
  set max_memories = excluded.max_memories,
      requests_per_minute = excluded.requests_per_minute,
      updated_at = now();
```

The per-token limits are the same kind of row. This raises the daily budget of
every token one user owns (a null column keeps the plan default), and changes
the free plan's default for everyone with a `plans` update:

```sql
insert into user_limits (user_id, token_requests_per_day)
values ('<user-uuid>', 20000)
on conflict (user_id) do update
  set token_requests_per_day = excluded.token_requests_per_day,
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
| Per-token check + 429 | `supabase/functions/_shared/api/router.ts` (REST, before the handler) and `mcp/index.ts` (beside the per-user check), via `_shared/limits/token-rate-limit-check.ts` | `packages/mcp-core/src/limits/token-rate-limit.ts` (`decideTokenRateLimit`, `tokenRateLimitMessage`), mirrored byte-for-byte to `_shared/limits/token-rate-limit.ts`; SQL in `supabase/migrations/00133_token_rate_limits.sql`, asserted in `migrations.test.sql` §133 |
| MCP error mapping | `supabase/functions/mcp/mcp-handler.ts` (distinct JSON-RPC code) | `LimitError.code` |

The Deno module is a **self-contained mirror** of `packages/mcp-core/src/limits/limits.ts`
(same convention as `_shared/scope/scope.ts` mirroring `mcp-core`'s scope validator)
— the edge function has no cross-package imports. Keep the two in sync when
either changes.

## Data retention

Four append-only tables grow with traffic and are not capped per user. The free
Supabase tier caps the whole database at 500 MB, so each has a retention, and
each retention is the **longest window a shipped reader actually queries**, never
shorter. A purge that drops rows a dashboard, API or CLI reader still asks for
makes a number disagree with the window its caption names.

| Table | Retention | Purge | Longest reader window (why) |
|-------|-----------|-------|------------------------------|
| `usage_events` | 7 days raw, then an hourly rollup | `lorekit_usage_rollup_run()` every six hours at :05 (`lorekit-rollup-usage-events`, 00134); `lorekit_purge_old_usage_events()` daily 02:00 UTC (`lorekit-purge-old-usage-events`) stays as a 90-day backstop | No reader needs an individual event older than 7 days: every aggregate is additive and survives in the rollup. See [The `usage_events` rollup](#the-usage_events-rollup). |
| `usage_events_hourly` | 200 days | the same job | The longest window a reader asks for: Insights' 90d preset plus its equal-length comparison window is 180 days, and the read-activity and activity routes default to 200. |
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

### The `usage_events` rollup

`usage_events` is the one table whose size follows **call volume**: one automated
client reached 17.5k rows a day (the long-run average is 2.1k), and 90 days of
that is ~1.58M rows, ~775 MB, more than the whole 500 MB cap. No retention at or
above the readers' 180-day reach can fix that, so migration 00134 changes what a
row of history costs instead of how long it is kept.

- **Raw rows keep 7 days.** Older history lives in `usage_events_hourly`: one row per
  distinct (UTC hour, user, tool, outcome, scope type, scope, client, kind, host,
  correlation id) with the counts, record and duration sums, peak `memory_count`,
  `session_kind` and first/last-seen times. A busier client adds counts to a row, not
  rows, so the rollup follows the number of distinct tuples, not events. It is kept
  200 days.
- **Every reader reads one view**, `usage_events_all` (the raw tail plus the rollup):
  `lorekit_usage_stats` (`GET /memories/usage`, including the per-run drill-down),
  `lorekit_read_activity` (hour and day buckets), `lorekit_usage_memory_count_peak`,
  `lorekit_usage_runs` and the run's `session_kind` in `lorekit_memory_neighbours`.
  Their signatures and answers do not change. No reader needs a per-event row, because
  runs are group-bys over the correlation id the rollup keeps. A COUNT still describes
  the rows its LIST returns: the run list and the drill-down read the same view.
- **Exact inside the raw tail, hour-accurate outside it.** A rollup hour belongs to the
  window that contains its start, so a window and its equal-length comparison window
  partition exactly and nothing is counted twice. The only approximation: for a window
  that reaches back past 7 days, the hour containing its old edge goes whole to the
  older side, by at most one hour. A `since` older than 200 days returns what remains.
- **The job builds, verifies, then deletes.** `lorekit_usage_rollup_run(keep, rollup_keep,
  max_hours)` rolls raw rows older than `keep` into the rollup in chunks of at most
  `max_hours` (168), runs `lorekit_usage_rollup_verify` over the chunk (events, records,
  duration and peak must match the raw rows exactly, per hour and dimension), and only
  then deletes that chunk's raw rows and advances the watermark. A mismatch raises, so
  nothing is deleted and `cron.job_run_details` shows the failure. Per user and hour only
  the 50 busiest correlation ids keep their id (the rest count under "no correlation"),
  so a client that mints a unique id per call cannot grow the rollup with its calls.
  Both functions are service-role only. A chunk holds SHARE ROW EXCLUSIVE on `usage_events`
  (inserts wait, reads do not; about 100 ms for a week of backlog) so every row it builds,
  verifies and deletes is committed and visible to all three steps. A writer that backdates
  `created_at` behind the watermark is invisible to readers, so none may (production stamps
  `now()`; the preview seed must not write rows older than 7 days after a job run).
- **Backfill.** The migration moves no data and changes no reader's answer. The job
  clears the backlog itself, a week per call, so the existing ~83 days take about twelve
  calls (three days at six hours apart, or run `select lorekit_usage_rollup_run();` by hand).
  `select * from lorekit_usage_rollup_verify(<from>, <to>)` shows the equality check on
  its own at any time (no rows = equal) and
  `node supabase/tests/run-migrations-section.mjs 134` proves readers return identical
  answers before and after.
- **Space.** Deleting rows stops the table growing at once, but the 500 MB gauge counts
  `pg_database_size`, and only a rewrite returns the file's space. Migrations must not
  rewrite `usage_events` (`supabase/migrations/REVIEW.md`), so once the backlog is gone a
  person runs `vacuum full usage_events;` one time (ACCESS EXCLUSIVE for about a second on
  the ~80k live rows).

| `usage_events` | rows | size | note |
|---|---|---|---|
| Before (production, 2026-12-22) | 202,956 | 102.3 MB | 35 MB heap + 67 MB indexes, 90 days, ~504 B a row |
| After the job and one `vacuum full`, today | 81,806 raw + ~27k rollup | ~48 MB (41 + 7) | estimated from those counts and measured per-row sizes; the 7-day tail still holds the heavy days |
| Same, once the heavy days age out | ~15k raw + ~27k rollup | ~14 MB | at the 2.1k/day average |
| Steady state at 17.5k events/day | 122k raw + ~84k rollup (200 days) | ~82 MB | raw 90 days would be 1.58M rows, ~775 MB |

Measured on production: 121,150 rows older than 7 days become 25,154 rollup rows (4.8x);
the last four full days, one heavy client, were 63,597 events in 968 rollup rows (66x).
A scratch-PG16 run on a production-shaped dataset (198.8k rows) went from 78.8 MB to
24.0 MB raw + 5.2 MB rollup. The rollup grows by about 300 rows a day on normal traffic
plus about 120 for the heavy client, so ~20 MB at 200 days, whatever the call volume.

Counters on `memories` (`read_count`, `opened_count`, `last_read_at`) are
lifetime values, independent of `memory_read_daily`. Purging the rollup never
changes them, and the lore-utility census and per-lesson chips read only them.
