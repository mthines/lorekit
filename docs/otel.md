# OpenTelemetry & Dash0

LoreKit emits traces and metrics to Dash0 from every layer of the stack, and
OTLP log records from the Edge Functions and the Next.js server
([Logs](#logs) below).

## What's instrumented

| Layer | SDK | Signals |
|-------|-----|---------|
| Edge Function (Deno) | Lightweight OTLP/JSON via `fetch()` | Traces per tool call + webhook; DB child spans named by `db.query.summary` (`SELECT memories`) with a parameterised `db.query.text`; `http.route` + `error.type` on root spans; self-time attribution on every root span; log records from `span.log()`, linked to their span; Postgres query-cost metrics (opt-in) |
| Next.js server | `@vercel/otel` | HTTP server spans, Supabase query spans, custom INTERNAL spans for every mutating server action; every `logger.*` call as an OTLP log record linked to the active span |
| Browser (RUM) | `@dash0/sdk-web` | Page loads, navigation, Web Vitals, fetch tracing, errors, sessions |
| CLI (`@lorekit/cli`) | Lightweight OTLP/JSON via `fetch()` (zero-dep, no SDK) | One span + one counter point per human-facing command (`install` / `uninstall` / `doctor` / `list` / `search` / `show` / `stats` / `scopes` / `diff` / `tree` / `lint` / `dedupe` / `obligations` / `link` / `migrate`) |

All signals carry `service.namespace=lorekit` so you can filter the full stack in one Dash0 query.

> **Profiles are not among the signals, and cannot be.** Dash0 collects profiles
> with a host-level eBPF agent and LoreKit has no host to run one on. What
> replaces it: [self-time attribution](#self-time-attribution-every-root-request-span)
> per request, and [query-level profiling](#query-level-profiling) from
> `pg_stat_statements`. The full reasoning is in that second section — read it
> before proposing a profiler.

> For how the four services correlate into one trace (W3C `traceparent`
> propagation), a review of telemetry quality against the OTel semantic
> conventions, and the tests that guard both, see
> [telemetry-quality-review.md](./telemetry-quality-review.md).

---

## Logs

Two components export OTLP log records. Both put them on the same resource as
their spans and send them through the same `OTEL_EXPORTER_OTLP_*` variables, so
logs need no configuration of their own.

| Component | How to log | Export path |
|-----------|------------|-------------|
| Edge Functions (`api`) | `span.log('ERROR' \| 'WARN' \| 'INFO' \| 'DEBUG', message, attrs?)` on any span | Queued on the span's `ExportBatch` and posted to `/v1/logs` by the same `post()` that sends the spans: after the response under `EdgeRuntime.waitUntil`, or by a `detachedChild`'s own awaited `flush()` |
| Next.js server (`web`) | `logger.info` / `logger.warn` / `logger.error(message, attrs?)` from `lib/telemetry.ts` | `@vercel/otel`'s LoggerProvider, fed by a `BatchLogRecordProcessor` + `OTLPLogExporter` that `instrumentation.ts` registers when an endpoint is set; flushed after each response with `after()` |

- **`console.*` never reaches Dash0.** Supabase keeps edge console output in its
  own function logs, and Vercel keeps stdout in its runtime log view. Use
  `span.log()` / `logger.*` for anything an operator should find in Dash0.
- **Every record links to its span.** The edge copies the span's `traceId` /
  `spanId`; on `web` the SDK stamps them from the active context. A log record
  in Dash0 opens its trace in one click.
- **The edge message is URL-redacted** the way `span.error()`'s is
  (`redactUrls`). Attributes follow the span-attribute rules: bounded values, no
  credentials, no user-supplied strings.
- **Background work logs on a `detachedChild`.** `traceRequest` flushes the
  request batch in its `finally`, so a `span.log()` on the request span from a
  `waitUntil` task that finishes later is silently dropped — exactly like a late
  span. Log on the span `detachedChild()` returns and await its `flush()`.
- **`web` flushes per response because `@vercel/otel` does not.** It flushes its
  span processors when a root span ends but the LoggerProvider only on
  shutdown, and a Vercel function can be frozen with records still queued.
  `flushLogs()` reaches the provider through the global logs API: Next.js
  compiles `instrumentation.ts` apart from the route and server-action bundles,
  so a processor exported from a module is not guaranteed to be the registered
  one.
- **`web` still writes the JSON line to stdout/stderr**, for Vercel's log view
  and local development. Do not also forward stdout to Dash0 with a Vercel log
  drain, or every record arrives twice.
- **Guarded by** `packages/mcp-core/src/telemetry/otel-logs.spec.ts` (executes
  the edge export path under vitest, so it runs in CI's `nx test mcp-core`),
  `packages/web/src/lib/telemetry.spec.ts` (the web logger and its flush) and the
  "OTLP log export" block of `packages/mcp-core/src/telemetry/otel-conventions.spec.ts`.

To check it end to end, filter Dash0's Logs view on `service.namespace = lorekit`
and `service.name` = `api` or `web`.

---

## Custom spans (Edge Function)

Every `tools/call` invocation produces a trace tree:

```
lorekit.memory.write   (INTERNAL — tool dispatch)
  └── CALL memory_write               (CLIENT — Postgres; parameterised db.query.text)
```

Attributes on `lorekit.memory.*` spans:

| Attribute | Example | Notes |
|-----------|---------|-------|
| `lorekit.tool.name` | `memory.write` | Bounded set — safe as metric dimension |
| `auth.user_id` | `6e05fc90-…` | The caller's Supabase user UUID (pseudonymous), the same id the root request span and `usage_events.user_id` carry. Repeated here — and on the REST handler spans (`lorekit.memories.get/quota`, the write route, …) — because span metrics cannot join a child span to its parent: per-user counts of `lorekit.write.inserted` or `lorekit.memory.count` need the id on the span that holds them. **Omitted** for service-role callers, never empty. Guarded by `mcp-guards/tool-span-user-identity.spec.ts` |
| `lorekit.scope` | `repo::mthines/gw-tools` | Canonical scope string |
| `lorekit.scope.type` | `repo` | `global` \| `project` \| `repo` \| `branch` \| `mixed` (a multi-type `memory.search`, or a batch `memory.read` whose `refs` span several scope types) \| `invalid` (ungrammatical input). **Omitted entirely** when the operation carries no scope — never a placeholder. Resolved by the shared `scope-type-attribute.ts`. A batch read names its scopes inside `refs` rather than in a `scope` argument or query string, so MCP resolves them from the parsed refs and REST's handler reports the type to the router through `X-LoreKit-Scope-Type` — see "Scope attribution for body-carried scopes" below |
| `lorekit.key` | `aw-lessons::worktree-naming` | Lesson key |
| `lorekit.source_agent` | `aw-executor` | Agent that triggered the write |
| `lorekit.trigger` | `stuck-loop` | What triggered the write |
| `lorekit.plan` | `free` | User's plan at call time |
| `lorekit.duration_ms` | `42` | Wall-clock handler duration (milliseconds) |
| `lorekit.write.inserted` | `true` | Write path only: `true` = new row, `false` = update |
| `lorekit.value.bytes` | `312` | Write path only: byte length of the value |
| `lorekit.tags.count` | `2` | Write path only: number of tags supplied |
| `lorekit.result.count` | `17` | List / search results: row count returned |
| `lorekit.requested_limit` | `500` | `memory.list` / `memory.search` / `memory.list_archived`: the caller's `limit` argument BEFORE the server clamps it to the route's cap. Compare against `lorekit.result.count` to tell "got everything asked for" apart from "got the cap" |
| `lorekit.limit_capped` | `true` | Same three tools: whether `requested_limit` exceeded the cap and was clamped down |
| `lorekit.refs.requested` | `40` | Batch `memory.read` / `POST /memories/read`: how many `scope::key` refs the caller sent, BEFORE parsing |
| `lorekit.refs.count` | `32` | Same two routes: how many survived parsing. Same pairing as `requested_limit`/`result.count` — the gap is refs dropped as unparseable or truncated past the 32-ref cap, and it is the ONLY place either loss is visible (neither reaches the response's `missing` list) |
| `lorekit.refs.missing` | `5` | Same two routes: how many parsed refs resolved to no row — the length of the response's own `missing` list, stamped from that same list. The complement of `result.count`, and not derivable from it: 3 rows from a 20-ref batch and 3 rows from a 3-ref batch are the same `result.count`, but only the first is an agent working from a stale ref list |
| `lorekit.read.unscoped` | `true` | Singular `memory.read`: the caller named no scope, so the key was resolved across every visible scope by precedence (see [decisions](./decisions.md#an-omitted-scope-means-everywhere-not-global)). `lorekit.scope` then reports the scope that ANSWERED, not one the caller asked for |
| `lorekit.read.candidates` | `3` | Same tool: how many rows the key matched before precedence picked one. `1` is unambiguous; anything higher means the response carried `other_scopes` and the caller is reading a key that lives in several places |
| `lorekit.list.unscoped` | `true` | `memory.list` / `memory.list_archived`: listed across every visible scope rather than one. `lorekit.scope` is OMITTED on these, per the rule above — there is no single scope to name |

#### Scope attribution for body-carried scopes

`POST /memories/search` and `POST /memories/read` name their scopes in the
request BODY. The router never consumes the body — that is the handler's — so it
cannot resolve `lorekit.scope.type`, `usage_events.scope_type`, `.scope` or
`.scope_count` for those routes from the query string alone. The handler
therefore reports them back on the response, and the router reads them after the
handler returns (the same post-response read `X-LoreKit-Result-Count` already
uses):

| Response header | Feeds | Set when |
|-----------------|-------|----------|
| `X-LoreKit-Scope-Count` | `usage_events.scope_count` | The body named at least one scope |
| `X-LoreKit-Resolved-Scope` | `usage_events.scope` | The body named exactly ONE distinct scope |
| `X-LoreKit-Scope-Type` | `lorekit.scope.type`, `usage_events.scope_type` | The scopes resolve to a type |

The type is a separate header rather than something derived from the resolved
scope, because `X-LoreKit-Resolved-Scope` is absent precisely when a batch spans
several scopes — the case whose type is the informative `mixed`. The handler
produces the value with the same shared `scopeTypeAttribute` the router uses on
the query-string path, and the router re-checks it with that module's own
`parseScopeTypeAttribute`: an absent or unrecognised value records no type, so
the dimension stays bounded by a validator on the reading side rather than by
trust in the writer.

Rate-limit attributes on the root `lorekit.mcp` span:

| Attribute | Example | Notes |
|-----------|---------|-------|
| `rate_limit.allowed` | `true` | Whether the request was allowed |
| `rate_limit.current_count` | `47` | Current window request count |
| `rate_limit.limit_value` | `120` | Effective RPM limit |
| `rate_limit.token.allowed` | `false` | The per-API-token check (00133). Set on the root `lorekit.mcp` span, and on the handler span of a REST route, for an `api_key` request only |
| `rate_limit.token.window` | `day` | Which window refused it: `minute` \| `day`. Present only on a refusal |
| `rate_limit.token.limit_value` | `5000` | That window's effective limit. Present only on a refusal |

A per-token refusal is a `rate_limited` row in `usage_events` (REST: the router's single recording site; MCP: `toolName: 'transport'`). Find the offender with `auth.token_id` on the root span.

### Self-time attribution (every root request span)

`traceRequest` splits each request's duration into time spent waiting on
something else and time spent in our own code. Stamped on **every** root span of
**every** edge function — these are numeric measures, not dimensions, so they add
no cardinality and need no sampling.

| Attribute | Example | Notes |
|-----------|---------|-------|
| `lorekit.io.wait_ms` | `38` | Wall-clock ms with at least one outbound (CLIENT) call in flight. Concurrent calls count **once** |
| `lorekit.io.calls` | `3` | How many outbound calls were made. Summed, not merged — this is what separates an N+1 from one slow query |
| `lorekit.self_time_ms` | `7` | Request duration no child span accounts for: scope expansion, payload building, JSON, runtime overhead |

This is the closest thing to a CPU profile a Supabase Edge Function can produce
— see [Query-level profiling](#query-level-profiling) for why an actual profiler
is not an option. Any span with `kind = CLIENT` feeds the ledger, so a
hand-rolled `span.child(..., SPAN_KIND_CLIENT)` around a `fetch` is attributed
without touching the helper.

The intervals are **merged, not summed**, and that is the whole subtlety.
Handlers issue concurrent queries (`Promise.all`); adding two 40 ms queries that
ran side by side would claim 80 ms of wait in a request that waited 40, and the
self time computed from it would go negative — reading as "instant" on exactly
the requests worth investigating. The merge lives in the pure
`packages/mcp-core/src/telemetry/io-ledger.ts` (mirrored to `_shared/`) so it is unit
tested rather than only observable as a wrong number on a chart.

Useful queries:

- `lorekit.self_time_ms` high with `lorekit.io.calls` low → our code is the cost.
- `lorekit.io.calls` high with each DB span short → an N+1; look at the child spans.
- `lorekit.io.wait_ms` ≈ the span duration → we are purely waiting on Postgres;
  go to the query metrics below.

---

## Query-level profiling

### Why there is no CPU profiler

Dash0 collects profiles with a **host-level eBPF agent** (the OpenTelemetry eBPF
profiler, deployed by the Dash0 Kubernetes operator). LoreKit has no host to run
one on: every runtime is managed serverless — Supabase Edge Functions on managed
Deno isolates, the dashboard on Vercel. There is no node, no DaemonSet, and no
privileged sidecar. Supabase's edge runtime also exposes no userland V8 profiler
to sample from.

The in-process alternative does not exist yet either: OTLP **profiles** reached
public Alpha in March 2026, the SIG states it should not be used for critical
production workloads, and the JS SDK has no profiles exporter
([opentelemetry-js#6500](https://github.com/open-telemetry/opentelemetry-js/issues/6500)).
There is no Deno equivalent at all.

And it would tell us little. These handlers are I/O-bound, so a sampled stack is
mostly "awaiting fetch". `createTracedClient` already opens a CLIENT span per
round-trip, so the trace waterfall already attributes request time to specific
queries — better than a profile would.

A prior Node.js MCP server (`packages/mcp-server/`) would have been the one
component that could be truly profiled, if it were ever deployed to a VM or
Kubernetes where the eBPF profiler can attach. It was never deployed and has
since been removed.

### What we profile instead

The time goes into SQL, and Postgres already profiles itself.
`pg_stat_statements` holds **server-side cost per statement shape, aggregated
across every caller** — the one thing per-request CLIENT spans cannot see, since
they time each round-trip from the caller's side, one request at a time.

```
pg_cron (every 5 minutes — 00124; was every minute)
  └── lorekit_export_db_query_stats()      ← inert without vault secrets
        └── pg_net → POST /functions/v1/profiling
              ├── lorekit_db_query_stats(20)          ← top-N reader RPC
              │     └── buildDbQueryMetrics()          ← pure mapper
              ├── lorekit_db_table_stats()            ← per-table reader RPC (00125)
              │     └── buildDbTableMetrics()          ← pure mapper
              └── one POST → Dash0 /v1/metrics
```

Three metrics, all **cumulative monotonic sums**:

| Metric | Unit | Meaning |
|--------|------|---------|
| `lorekit.db.query.time` | `s` | Cumulative server-side execution time per statement shape |
| `lorekit.db.query.calls` | `{call}` | Cumulative executions |
| `lorekit.db.query.rows` | `{row}` | Cumulative rows returned or affected |

Datapoint attributes — all bounded:

| Attribute | Example | Notes |
|-----------|---------|-------|
| `db.queryid` | `-3590487284026153938` | `pg_stat_statements.queryid`, as a **string** — it is an int64 and would lose precision as a JSON number |
| `db.query.text` | `insert into memories(scope,key,value) values ($1,$2,$3)` | The normalised statement, whitespace-collapsed and truncated to 512 chars |
| `db.query.toplevel` | `false` | `false` = executed inside a function body. LoreKit's writes run inside RPCs, so the outer `select memory_write(...)` and its inner statements both appear; **filter on this or you double-count** |
| `db.system` | `postgresql` | |

There is deliberately **no tenant dimension**. `pg_stat_statements` aggregates by
statement shape across all callers, so it has no user to attribute a row to, and
inventing one would both lie and make the cardinality unbounded.

Mean latency is a derived query — `rate(lorekit.db.query.time) /
rate(lorekit.db.query.calls)` — rather than a fourth metric that could disagree
with the other two.

### Why cumulative, not deltas

`pg_stat_statements` counters are cumulative since `stats_reset`, and they are
exported that way: each datapoint's `startTimeUnixNano` carries the reset
timestamp, so Dash0 does the differencing and reads a reset as a **new series**
rather than as negative traffic. Computing deltas in the exporter would mean
persisting the previous snapshot somewhere and re-implementing reset detection in
a new place.

A consequence worth knowing: a dropped scrape costs **resolution, not data** —
the next scrape still carries the full cumulative total. That is why the cron
poke is fire-and-forget.

### Per-table counters (00125)

The same scrape also reads `lorekit_db_table_stats()`: `pg_stat_user_tables` and
`pg_statio_user_tables` for a **fixed allowlist** of the tables written on the
request path — `memories`, `memory_read_daily`, `rate_limit_counters`,
`audit_log`, `usage_events`, `api_tokens`, `memory_citations`. It answers what
`pg_stat_statements` cannot: whether a table's updates are HOT (00124's whole
point), how many dead tuples autovacuum is chasing, and which table's blocks are
read from disk rather than shared buffers — the per-table view of a Disk IO
budget. Service-role only, like the query reader.

Every point carries `db.table` and `db.system=postgresql`, nothing else.

| Metric | Kind | Unit | Source column |
|--------|------|------|---------------|
| `lorekit.db.table.tup_ins` | sum | `{row}` | `n_tup_ins` |
| `lorekit.db.table.tup_upd` | sum | `{row}` | `n_tup_upd` (HOT updates included) |
| `lorekit.db.table.tup_hot_upd` | sum | `{row}` | `n_tup_hot_upd` |
| `lorekit.db.table.tup_del` | sum | `{row}` | `n_tup_del` |
| `lorekit.db.table.seq_scan` | sum | `{scan}` | `seq_scan` |
| `lorekit.db.table.idx_scan` | sum | `{scan}` | `idx_scan` (0 for a table with no index) |
| `lorekit.db.table.heap_blks_read` | sum | `{block}` | `heap_blks_read` — table blocks read from disk |
| `lorekit.db.table.heap_blks_hit` | sum | `{block}` | `heap_blks_hit` |
| `lorekit.db.table.idx_blks_read` | sum | `{block}` | `idx_blks_read` — all of the table's indexes |
| `lorekit.db.table.idx_blks_hit` | sum | `{block}` | `idx_blks_hit` |
| `lorekit.db.table.autovacuum_count` | sum | `{run}` | `autovacuum_count` |
| `lorekit.db.table.live_tup` | **gauge** | `{row}` | `n_live_tup` (an estimate) |
| `lorekit.db.table.dead_tup` | **gauge** | `{row}` | `n_dead_tup` (an estimate; drops when vacuum runs) |

The sums are cumulative since the database's last `pg_stat_reset()`
(`pg_stat_database.stats_reset`, the epoch when never reset), exported the same
way as the query sums. The two tuple counts are gauges because they go down: as
a monotonic sum, every vacuum would read as a counter reset.

Useful queries:

- HOT ratio: `rate(tup_hot_upd) / rate(tup_upd)` by `db.table` — near 1 for
  `memories` once 00124's fillfactor room is in use.
- Disk reads: `rate(heap_blks_read) + rate(idx_blks_read)` by `db.table`.
- Buffer hit ratio: `rate(heap_blks_hit) / (rate(heap_blks_hit) + rate(heap_blks_read))`.

Adding a table means a new migration that redefines the allowlist: it is a
constant in the function, never caller-supplied, because each table is 13 more
series.

### Cardinality

Each statement is one series **per metric**, so top-N is the dial. The endpoint
defaults to 20 and `lorekit_db_query_stats()` caps it at **200** regardless of
what is asked for. Membership of the top-N changes over time, so series appear
and disappear — expected, and the reason the cap is enforced in the RPC rather
than trusted to the caller.

### Turning it on

**Off by default** — the same posture as the embedding pipeline
([embeddings.md](./embeddings.md)). Migration `00074` ships the reader, the
exporter and the cron schedule, but the exporter returns `disabled` and posts
nothing until an operator provisions two Vault secrets:

```sql
select vault.create_secret(
  'https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/profiling',
  'lorekit_profiling_url');
select vault.create_secret('<service-role-key>', 'lorekit_profiling_key');
```

The gate is in one place, so this is the whole switch: no migration re-run and no
schedule edit. Turn it off again by deleting either secret.

The same two secrets switch on both families, `lorekit.db.query.*` and
`lorekit.db.table.*`; there is no separate switch for the table counters.

Requires the `pg_stat_statements` extension (Supabase preloads it) for the query
family; the table family reads built-in views and needs nothing. It needs no
new Dash0 credentials — the `profiling` function exports through the same
`OTEL_EXPORTER_OTLP_*` secrets every other function already uses.

### The row-scaling sweep

Full runbook, flags and how to read the output: [benchmarking.md](./benchmarking.md).

`scripts/migrations/sweep-rows.mjs` is the companion experiment to the metrics above, and
it answers a different question. The query metrics tell you what production is
doing *now*; the sweep tells you what it will do at 10× the rows — by growing
one user to 100k and measuring the same probes at each rung.

```bash
pnpm nx sweep supabase                                   # defaults
node scripts/migrations/sweep-rows.mjs --rungs 1000,5000,25000 --iterations 40
node scripts/migrations/sweep-rows.mjs --database-url postgresql://…  # bring your own DB
```

Add `--dry-run` to build the payloads and write them to `$TMPDIR` without
sending anything — useful when an ingress returns a bare `400`, or when the
export target is unreachable, since it turns "the export failed" into a
diffable artifact you can POST by hand.

It boots a **throwaway** PostgreSQL cluster, applies
`supabase/tests/bare-postgres-bootstrap.sql` plus every migration, and runs
`supabase/tests/row-scaling-sweep.sql`. Throwaway because the sweep is a
data-shape experiment: index bloat survives a delete, so it must never run
against production and preferably not against a shared preview project.

Local hardware is not Supabase hardware — the findings are the **shape** of the
curve and the **EXPLAIN plans**, never the absolute milliseconds. What it found
about the memory cap is in [limits.md](./limits.md#the-cap-is-also-a-write-cost-parameter).

**Every run exports to Dash0**, so runs are comparable across commits rather
than being a number in a terminal:

| Signal | Name | Notes |
|---|---|---|
| Trace | `lorekit.sweep` + `lorekit.sweep.rung` | Real timestamps from `sweep_phases`. Deliberately no span per probe — a p50 over 25 repetitions is an aggregate, not an interval |
| Gauge | `lorekit.sweep.probe.duration` (`s`) | `{probe, rows, quantile}` |
| Gauge | `lorekit.sweep.growth_factor` (`1`) | `{probe}` — p50 at the top rung ÷ p50 at the bottom. **~1.0 is indexed**; tracking the row multiple is a linear scan |
| Gauge | `lorekit.sweep.index.bytes` (`By`) | `{index}` — write amplification lives here |
| Gauge | `lorekit.sweep.rows` (`1`) | `{kind: total\|focal}` |

Gauges rather than sums because each is a measurement at a point in time (this
run, this commit), not something that accumulates.

The plan's top **scan** node rides on the rung span as `db.plan.node_type` —
`Seq Scan` becoming `Index Only Scan` is the entire signal an index change is
meant to produce, in one low-cardinality attribute rather than a diff of plan
text. (It is the top *scan*, not the outermost node: every probe is a
`count(*)`, so the outermost node is always `Aggregate` and would be constant.)

Resource identity: `service.name=sweep` (its own component, so benchmark
numbers never mix into `api`/`cli`/`web`/`mcp`),
`deployment.environment.name=test` **always** — a benchmark is synthetic by
construction — and `vcs.ref.head.revision` from git, which is what makes a run
attributable to the commit it measured. Compare runs on `service.name=sweep`
keyed by that revision.

**Sandbox note:** Node's built-in `fetch` ignores `HTTPS_PROXY`, so in a cloud
sandbox run the export with `NODE_USE_ENV_PROXY=1` — without it the POST goes
direct and returns `403 Host not in allowlist` even for an allowlisted host. See
the root CLAUDE.md sandbox baseline, point 6.

Export reuses the CLI's `resolveTelemetryConfig`, so it honours the same token
priority (`OTEL_EXPORTER_OTLP_HEADERS` > `LOREKIT_TELEMETRY_TOKEN` > baked-in),
the same `Dash0-Dataset` routing, and the same opt-outs (`LOREKIT_TELEMETRY`,
`DO_NOT_TRACK`). With no credential it prints `export skipped (no-credential)`
and still shows the tables — the sweep never fails because telemetry could not
be shipped.

### Checking it by hand

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/profiling | jq
```

```json
{ "exported": true, "statements": 20, "datapoints": 60,
  "metrics": ["lorekit.db.query.time", "lorekit.db.query.calls", "lorekit.db.query.rows"] }
```

Status codes are distinct on purpose — a `200` for a failed export would be a
cron job reporting success while nothing reaches Dash0:

| Status | Meaning |
|--------|---------|
| `200` | Exported. With `pg_stat_statements` absent or unreadable, only `lorekit.db.table.*` is sent: the body carries `warnings` and the span a `WARN` log |
| `401` | Not the service-role key. A user JWT and an `lk_*` token are both refused — these counters are the cluster's, not a caller's |
| `502` | Dash0 rejected the payload or was unreachable |
| `503` | Nothing to send, or nowhere to send it: neither reader returned a row, or `OTEL_EXPORTER_OTLP_ENDPOINT` unset |

The reader never raises. A missing extension, one installed but absent from
`shared_preload_libraries`, a version too old for `toplevel`, or a privilege
refusal all yield zero rows — an observability read must not be the thing that
breaks. The exporter is excluded from its own results (both the RPC and the view
name), or it would climb its own top-N at one scrape every 5 minutes and report on
itself forever.

---

## Website e2e runs (`service.name=e2e`)

The Playwright suite (`packages/web-e2e`, [smoke-tests.md](./smoke-tests.md))
ships every test attempt to Dash0 as its own trace, through a custom reporter,
`src/support/otel-reporter.ts`. Its span model is ported from the Dash0 repo's
`tests/e2e` reporter:

| Span | Carries |
|---|---|
| Root, one per test attempt (its own trace) | `test.case.name`, `test.case.result.status` (`pass`/`fail`, absent on a skip), `test.suite.name`, `code.file.path`/`code.line.number`, and `lorekit.e2e.{project,status,expected_status,retry,flaky,worker_index,duration_ms,tags,skip_reason}`. ERROR with an `exception` event when the attempt ended unexpectedly |
| Child, one per step | `test.step`s (the spec grammar's `WHEN`/`THEN`), Playwright actions, `expect`s and hooks, nested as Playwright nests them; `lorekit.e2e.step.category`. Fixture steps are folded away. Capped at 250 per test (`lorekit.e2e.steps_dropped` counts the rest) |

A retried test emits one trace per attempt, so a flake is two traces, the
second with `lorekit.e2e.flaky=true`. Run-wide values ride the resource:
`lorekit.e2e.target`, `lorekit.e2e.base_url`, `lorekit.correlation_id` (the
same run key the CLI, REST and MCP smokes send as the `X-LoreKit-Correlation-Id`
header, recorded on `usage_events` rather than on a span), and the
`cicd.pipeline.*` of the GitHub run.

**What it never sends:** the value of any typing step. Playwright titles
`locator.fill(x)` as `Fill "x"`, which for the sign-in step is the test
account's password, so `Fill`/`Type`/`Insert`/`Press`/`Key up`/`Key down`
become `Fill "…"`. The same values are scrubbed from error text, where a failed
action's call log echoes them as `fill("x")`, and the configured secrets
(`E2E_USER_PASSWORD`, `LOREKIT_TESTING_USER_PW`, `E2E_SUPABASE_SERVICE_ROLE_KEY`)
are blanked from it whatever shape they arrive in. It also drops stdout, stderr, attachment paths, username and
hostname, which the Dash0 original records, and it rewrites absolute paths in
error messages and stack traces (repo root → relative, home directory → `~`) so
a failed local run does not ship the username. `otel-spans.test.ts` pins this.

Export reuses `scripts/telemetry/otlp-export.mjs` and the CLI's
`resolveTelemetryConfig`, exactly as the eval exporter does: same token
priority, `Dash0-Dataset` routing, opt-outs and the hard-coded
`deployment.environment.name=test`. Nothing is sent unless that resolver
enables export — a credential (`LOREKIT_TELEMETRY_TOKEN`,
`OTEL_EXPORTER_OTLP_HEADERS`) or an explicit `OTEL_EXPORTER_OTLP_ENDPOINT` — so a
local shell that exports any of those sends, as the CLI does. Spans are sent once, from `onEnd`, and a failed export prints a line
without failing the run. `E2E_OTEL_OUT=<file>` writes the payload to a file,
sent or not.

In CI the Playwright steps of `web-e2e` (ci.yml), `e2e-web-staged` and
`smoke-production` (deploy.yml) carry the existing `LOREKIT_TELEMETRY_TOKEN`.
Compare runs on `service.name=e2e`, keyed by `vcs.ref.head.revision` or
`cicd.pipeline.run.id`.

## Eval runs (`service.name=eval`)

Full runbook, arms and how to read a summary: [`packages/evals/README.md`](../packages/evals/README.md).

The evals are the other synthetic experiment in this repo, and they answer the
question the sweep does not: **does giving an agent lore actually change what it
does?** `packages/evals` drives a headless `claude -p` against the real
`lorekit mcp` stdio server and the real `SessionStart` hook, on a scratch store,
and grades the transcripts. Every run is a set of *reps* — one agent session
each — grouped into cells (arms for `golden`, framing variants for `variants`).

Those numbers only mean something across commits. A rate printed in a terminal
and lost is a number nobody can compare a month later, so
`scripts/telemetry/eval-telemetry.mjs` ships each run to Dash0:

```bash
node scripts/telemetry/eval-telemetry.mjs packages/evals/.eval-out            # newest run
node scripts/telemetry/eval-telemetry.mjs packages/evals/.eval-out/golden-…   # a specific run
node scripts/telemetry/eval-telemetry.mjs <path> --dry-run                    # build, print, send nothing
```

It reads a finished `summary.json` **downstream of the harness** rather than
exporting from inside it. That ordering is the point: a failed export can never
retroactively fail an experiment that already spent real model money and already
produced its result. The CI workflow runs it as `if: always()`.

| Signal | Name | Notes |
|---|---|---|
| Trace | `lorekit.eval` + `lorekit.eval.rep` | One root span for the run, one child per rep — the rep is the unit of the experiment. Real `startedAt`/`finishedAt` from the harness; a rep with no timestamps is laid at the root's start and stamped `lorekit.eval.timing=synthetic` rather than being dropped |
| Gauge | `lorekit.eval.success_rate` (`1`) | `{arm, task, variant}` |
| Gauge | `lorekit.eval.mean_score` (`1`) | `{arm, task, variant}` |
| Gauge | `lorekit.eval.reps` (`{rep}`) | `{arm, task, variant, rep_state: usable\|discarded\|ran}` — the denominator, exposed so a rate is never read without its N |
| Gauge | `lorekit.eval.cost` (`{USD}`) | `{arm, task, variant}` |
| Gauge | `lorekit.eval.duration` (`s`) | `{arm, task, variant}` — mean wall time per rep |
| Gauge | `lorekit.eval.lift` (`1`) | `{measure}` — `golden`: `success_rate\|mean_score\|repeated_mistake` vs a `baseline` arm; `variants`: `on_target\|off_target\|net` |
| Gauge | `lorekit.eval.tokens_per_point` (`{token}`) | `{variant}` — what a framing costs per point of lift |

Gauges, not sums, for the same reason the sweep uses them: each is a measurement
of one run at one commit, not something that accumulates.

**Three invariants are load-bearing, and they are the reason this is not just a
`for` loop over the summary:**

- **Rates are over `usableReps`, and a cell with zero usable reps emits no
  datapoint at all** — never `0.0`. A contaminated rep is DISCARDED, not
  averaged, so "nothing was measured" and "the arm scored zero" must not render
  as the same point on a chart.
- **`cost` is the deliberate exception**: it sums every BILLED rep, discarded
  ones included, because a discarded rep still cost money.
- **Aggregates are READ from the summary, never recomputed here.** The exporter
  cannot become a second, quietly-divergent grader.

A rep the harness discarded is an ERROR span; a rep that merely failed its task
is OK — failing is a valid measurement, losing the rep is the harness failing to
measure anything. When *every* rep was discarded the root span is ERROR too, and
the run's `caveat` rides on the root **verbatim**, so a chart can never show a
number whose caveat was left behind in a terminal.

Resource identity: `service.name=eval` (its own component — eval traffic is
synthetic and must never mix into `api`/`cli`/`web`), `service.namespace=lorekit`,
`deployment.environment.name=test` **always**, and `vcs.ref.head.revision` from
git, which is what makes a run attributable to the commit it measured. Compare
runs on `service.name=eval` keyed by that revision.

Export reuses the CLI's `resolveTelemetryConfig` through the shared
`scripts/telemetry/otlp-export.mjs`, so it honours the same token priority
(`OTEL_EXPORTER_OTLP_HEADERS` > `LOREKIT_TELEMETRY_TOKEN` > baked-in), the same
`Dash0-Dataset` routing and the same opt-outs (`LOREKIT_TELEMETRY`,
`DO_NOT_TRACK`). Sharing that module is what keeps the metrics on the same
resource as the spans — a metric on a divergent resource silently stops
correlating. With no credential it prints a stated reason and exits 0; it exits
non-zero only when it *was* configured and the POST failed.

In CI this is the last step of the `live` job in
[`.github/workflows/evals.yml`](../.github/workflows/evals.yml), using the
existing `LOREKIT_TELEMETRY_TOKEN` secret — no new credential.

**Sandbox note:** as with the sweep, Node's built-in `fetch` ignores
`HTTPS_PROXY`, so in a cloud sandbox run the export with `NODE_USE_ENV_PROXY=1`.
See the root CLAUDE.md sandbox baseline, point 6.

---

## Retention-policy sweep

### Why this exists

`lorekit_groom_sweep()` (migrations 00088/00093) is the nightly job that
auto-archives memories matching an enabled `mode='auto'` retention policy —
and until migration 00095 it was invisible end-to-end. pg_cron called it
DIRECTLY, as a raw SQL statement running entirely inside Postgres: no span, no
metric, nothing to tell apart "ran and archived nothing" from "did not run at
all" from "failed silently". An operator watching data they expected archived
stay put had no telemetry to distinguish those cases — only the DB's own
`cron.job_run_details`, which Dash0 never sees.

This mirrors the identical problem [query-level profiling](#query-level-profiling)
already solved for `pg_stat_statements` — a pg_cron job whose *work* needs to be
observable, not just run — applied the same way:

```
pg_cron (nightly, 03:17 UTC)
  └── lorekit_export_groom_sweep()         ← inert without vault secrets
        └── pg_net → POST /functions/v1/groom-sweep
              └── lorekit_groom_sweep_and_record()   ← runs lorekit_groom_sweep()
                    │                                    UNCHANGED, then records
                    └── buildGroomSweepMetrics()          the result
                          └── POST → Dash0 /v1/metrics
```

`lorekit_groom_sweep_and_record()` (migration 00095) does not change
`lorekit_groom_sweep()`'s tested archiving behaviour at all — it calls it
exactly as pg_cron always has, then records the run into a singleton counter
row (`groom_sweep_stats`) so the Edge Function can export TRUE cumulative
sums, matching `lorekit.db.query.*`'s convention, instead of a per-run delta
that would need its own reset-detection to be safe against a dropped tick.

### What ships

Two metrics, both **cumulative monotonic sums**:

| Metric | Unit | Meaning |
|--------|------|---------|
| `lorekit.groom.sweep.runs` | `{run}` | Cumulative number of nightly sweep executions |
| `lorekit.groom.sweep.archived` | `{memory}` | Cumulative number of memories auto-archived across all sweeps |

No datapoint attributes — the sweep spans every user's auto+enabled policies
in one pass, so there is no single tenant to attribute a datapoint to.
Per-run detail (`archived_this_run`, `policies_evaluated`) is carried as
`lorekit.groom_sweep.*` attributes on the `lorekit.groom_sweep` span instead
of as metric dimensions, since those are per-run snapshots, not cumulative
counters — mixing the two shapes into one Sum would misread a run-over-run
drop as a counter reset.

Reading the two together answers both halves of "is the sweep working":

- **Did it run at all?** `increase(lorekit_groom_sweep_runs_total[26h])` — a
  window a little over the 24h schedule. Zero means the cron stopped firing
  (the `lorekit_groom_sweep-url`/`-key` vault secrets went missing, pg_net or
  pg_cron got disabled, the Edge Function started rejecting the poke) — a
  stall.
- **Is it archiving what it should?** `increase(lorekit_groom_sweep_archived_total[24h])`
  staying at 0 while `runs` keeps incrementing and enabled `auto` policies
  exist is the regression case: the sweep is executing but nothing it
  evaluates matches anymore (a policy's conditions drifted, `enabled` got
  flipped off, a scope stopped resolving) — worth alerting on separately from
  an outright stall, since both look identical from "the data isn't being
  archived" alone.

Same OFF-by-default posture as profiling: `lorekit_export_groom_sweep()`
returns `'disabled: …'` and posts nothing until an operator provisions
`lorekit_groom_sweep_url` / `lorekit_groom_sweep_key` in Vault. Until then,
`lorekit_groom_sweep()` keeps running nightly exactly as it always has — this
migration adds observability, it does not gate the archiving itself.

### No check watches this yet

Neither `lorekit.groom.sweep.runs` nor `lorekit.groom.sweep.archived` has a
Dash0 Check Rule or dashboard panel watching it as of this migration — the
metrics exist but nothing pages on them yet. Once this ships and the Vault
secrets are set (so the series actually has data to alert on), propose two
checks via Dash0 chat (the `dash0` agent builds a Check Rule for a human to
review and create — this skill never creates one directly):

- **Stalled sweep**: `increase(lorekit_groom_sweep_runs_total[26h]) == 0` — the
  cron stopped firing.
- **Sweep running but archiving nothing**: the same absence over
  `lorekit_groom_sweep_archived_total`, scoped to when at least one
  `retention_policies` row has `mode='auto' AND enabled=true` — otherwise a
  quiet org with no auto policies would page for doing exactly what it should.

### Verifying it

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
  https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/groom-sweep | jq
```

```json
{ "exported": true, "archived_this_run": 3, "policies_evaluated": 2,
  "runs_total": 41, "archived_total": 118,
  "metrics": ["lorekit.groom.sweep.runs", "lorekit.groom.sweep.archived"] }
```

Status codes match profiling's: `200` exported, `401` not the service-role key,
`502` Dash0 rejected/unreachable, `503` nothing to send or nowhere to send it.

---

## Structured usage events (`usage_events` table)

In addition to OTLP traces, every significant tool call outcome is recorded as
a lightweight structured row in the `usage_events` Postgres table
(`supabase/migrations/00034_usage_events.sql`). These rows live **in Postgres,
not in Dash0** — use Supabase's SQL editor or a direct DB connection to query
them, not the Dash0 Explore UI. They are intentionally **flat and categorical**
(no PII, no key/value/scope strings) so they can be used for plan-sizing
analysis without a Dash0 token:

```sql
-- Daily active writers (free plan)
select date_trunc('day', created_at) as day, count(distinct user_id) as writers
  from usage_events
 where tool_name = 'memory.write'
   and outcome = 'ok'
   and plan_name = 'free'
 group by 1 order by 1 desc;

-- Cap-hit rate per plan — use to calibrate plan thresholds
select plan_name, count(*) filter (where outcome = 'cap_exceeded') as cap_hits,
       count(*) as total_writes,
       round(100.0 * count(*) filter (where outcome = 'cap_exceeded') / nullif(count(*), 0), 1) as pct
  from usage_events
 where tool_name = 'memory.write'
 group by plan_name;

-- p50 / p95 write duration per tool
select tool_name,
       percentile_cont(0.50) within group (order by duration_ms) as p50_ms,
       percentile_cont(0.95) within group (order by duration_ms) as p95_ms
  from usage_events
 where outcome = 'ok'
 group by tool_name order by tool_name;
```

| Column | Type | Notes |
|--------|------|-------|
| `user_id` | `uuid` | Supabase auth user UUID (pseudonymous, never email/handle) |
| `org_id` | `uuid` | Set for org-owned writes, null for personal |
| `plan_name` | `text` | `'free'` or a future plan name |
| `tool_name` | `text` | e.g. `memory.write`, `memory.search`, `transport` (rate-limit) |
| `scope_type` | `text` | `global` \| `project` \| `repo` \| `branch` \| `invalid` (ungrammatical `scope` argument) \| `null` (org tools, and any call with no singular `scope`) |
| `auth_type` | `text` | `api_key` \| `jwt` (excludes service-role) |
| `outcome` | `text` | `ok` \| `cap_exceeded` \| `rate_limited` \| `permission_denied` \| `error` |
| `duration_ms` | `integer` | Wall-clock handler time |
| `memory_count` | `integer` | Active memories at write time (write path only, future use) |
| `created_at` | `timestamptz` | Event timestamp |

Raw rows are kept for **7 days**. `lorekit_usage_rollup_run()` (every six hours, 00134) then folds older rows into `usage_events_hourly`, one row per distinct hour, user, tool, outcome, scope, client, kind, host and correlation id, kept 200 days, and deletes the raw rows only after `lorekit_usage_rollup_verify` finds the rollup equal to them. Every reader reads both through the `usage_events_all` view and gets the same answer; per-event SQL older than 7 days has to read the rollup. `lorekit_purge_old_usage_events()` (daily, 02:00 UTC) stays as a 90-day backstop. See [limits.md](./limits.md#the-usage_events-rollup).
Users can read their own rows (self-service "my usage" view via RLS).

---

DB child spans carry OTel database semconv. The span is NAMED by
`db.query.summary`; no filter value reaches the name or the statement, and a
failure's `error.message` has URLs redacted (see "Error messages" below):

| Attribute | Example |
|-----------|---------|
| span name = `db.query.summary` | `SELECT memories` / `CALL memory_write` — bounded: one per operation × table/function |
| `db.system` | `postgresql` |
| `db.operation.name` | `SELECT` / `INSERT` / `RPC` |
| `db.collection.name` | `memories` (the function name for an RPC) |
| `db.query.text` | `SELECT key,value FROM memories WHERE scope = $1 AND archived_at IS NULL LIMIT $2` — values are `$n` placeholders, `LIMIT` included |
| `server.address` | `pqokxlhvnosogizsjztg.supabase.co` — omitted for a BYOD client, whose host is the user's own project |
| `db.response.rows` | `7` |
| `db.response.status_code` | `23505` — the SQLSTATE / PostgREST code whenever PostgREST returns an error object, including `PGRST116` (a `.single()` with no row, which is not marked as an error); the span's `error.type` when it is one |

**Why the values are gone.** The span used to be named after the statement with
every filter value interpolated (`… WHERE key = 'reviewer-lessons::…'`,
`… to_tsquery('zsh glob no matches …')`, `… user_id = '6e05…'`). In the week
before the change that produced **511 distinct span names** on `api` — 287
carrying full-text search terms (which the CLI hook distils from an agent's
tool-failure text and keeps out of its own telemetry), 133 memory keys, 4 user
ids. A span name is a grouping key; and `db.query.text` is defined as the
sanitised statement. The rendering lives in the pure
`_shared/telemetry/span-semconv.ts`: identifiers from our code are kept, every
value is a placeholder, and a `.or()` logic string it cannot parse collapses to
`(?)` rather than being guessed at. `span-semconv.spec.ts` runs a real
`createTracedClient` chain with sentinel values and asserts none reaches the
exported span.

**Error messages.** Every span's `error()` / `clientError()` runs its message
through `redactUrls`, so a handler or root span that records a failed request's
message cannot carry its URL either. A failed DB span records PostgREST's error
text as `error.message`. A failed *request* is the dangerous case: postgrest-js does not
reject on a network failure, it **resolves** with `status: 0` and the request URL
— every filter value in its query string — in the message. That case records
`PostgrestError: fetch failed`; every other message (including a thrown error on
the rejection arm) is kept with URLs replaced by `<url>` (`redactUrls`). What is
left is Postgres's own wording, which can still echo a value (e.g. `invalid input
syntax for type uuid: "…"`, or the slug in `unknown_org: <slug>`). That residue
is why the token lookups in `mcp/auth.ts` / `_shared/api/auth.ts` stay off
`createTracedClient` as defence in depth (`mcp-auth-tracing.spec.ts`,
`rest-auth-tracing.spec.ts`).

### Root request spans: which API token, and how many bytes

Two attributes answer "which key is polling us, and what does it cost in egress".

| Attribute | Example | Set by |
|-----------|---------|--------|
| `auth.token_id` | `3f6c1a9e-…` | The `api_tokens.id` of the key that authenticated. **The row id only** — never the token or its hash. Stamped on the root span of `mcp` and of every REST function (and on the REST handler span, beside `auth.user_id`, because span metrics cannot join a child to its root). **Omitted**, never empty, for JWT and service-role callers: it exists only for `auth.type = api_key`. Resolved by the `api_tokens` lookup in `supabase/functions/mcp/auth.ts` and `supabase/functions/_shared/api/auth.ts`, which now also select `id`. Guarded by `packages/mcp-core/src/mcp-guards/token-id-attribution.spec.ts` |
| `http.response.body.size` | `1843` | Bytes of the response body, UTF-8, measured by `traceRequest` on **every** edge root span (`204`/`304` report `0`). **Uncompressed** — what the handler produced; the gateway's compression happens after and is not visible from inside the isolate, so treat it as an upper bound on wire egress. Omitted for a `text/event-stream` response, which is returned unread rather than buffered (no edge function streams today). The pure measurer is `packages/mcp-core/src/telemetry/response-size.ts`, mirrored into `supabase/functions/_shared/telemetry/response-size.ts` |
| `lorekit.cache.validation` | `not_modified` | Whether a conditional `GET` revalidated, stamped by `traceRequest` on the root span from the request's `If-None-Match` and the response status: `not_modified` for a `304` (whose `http.response.body.size` is `0`), `modified` for a `200` that answered a validator and carries its own `ETag` (the list changed, or the client's tag was stale; a route that issues no `ETag` is never counted). **Absent**, never empty, for a request that sent no validator and for any non-`GET`, so the series counts exactly the requests that revalidated. Bounded: two values. Today only `GET /memories` issues validators. The pure classifier is `cacheValidationOf` in `packages/mcp-core/src/rest/conditional-get.ts`, mirrored into `supabase/functions/_shared/api/conditional-get.ts` |

`auth.user_id` names the account; one account holds many tokens, so it cannot
tell a runaway key from the others. To find one, in Dash0 group the root spans
(`faas.name = memories`, `http.route = /memories`) by `auth.token_id` and sum
`http.response.body.size`. Map the uuid to a name in the database:
`select id, name, token_prefix, last_used_at from api_tokens where id = '<uuid>'`
(or by `user_id` for the account's whole list). Spans recorded before this
shipped carry no `auth.token_id`.

**How much a conditional GET saves.** `GET /memories` answers an `If-None-Match`
that names the current list with a body-less `304`. For the client that prompted
it (one token, ~18,000 `GET /memories` a day at ~466 KB each, ~8 GB/day) a `304`
turns ~466 KB of `http.response.body.size` into `0`. **Invocations and database
reads are unchanged**: a `304` is a full edge invocation that runs the same list
query, so the saving is egress only. A 304 is still a read, so it records the
same usage event and per-memory read counters as a `200` (`LOREKIT_RECORD_READS=off`
silences both alike). Measure it by grouping root spans on
`lorekit.cache.validation` and `auth.token_id`; a token with no `not_modified`
spans is a client that does not send `If-None-Match`.

### Root request spans: `http.route` and `error.type`

| Attribute | Example | Set by |
|-----------|---------|--------|
| `http.route` | `/memories/:id`, `/mcp`, `/health` | `createRouter` once a route MATCHES (so a 403 carries it; a 404/405 does not), and each single-route function at the top of its `traceRequest` callback. Same shape as `url.path`, template not value. The router's handler child span keeps its function-relative `http.route` (`/:id`) |
| `error.type` | `UserInputError`, `MethodNotFound`, `missing_token`, `TypeError`, `23505`, `503` | Every `span.error()` / `span.clientError()` — an explicit type, else the `Name:` prefix of the message (`errorTypeFrom`), else `_OTHER`. Catch blocks pass `errorTypeOf(e)`: an `Error`'s name, else a PostgREST error object's `code` (those objects have no `name`, so `` `${e.name}: …` `` would read `undefined`). A 5xx response with nothing more specific records the status code. Never the message itself — that stays on `error.message`, with URLs redacted on every span |

**`http.route` renames the Dash0 operation.** With it present, Dash0 names a
root span's operation `{method} {route}` — `POST /mcp`, `GET /memories/:id` —
where it used to be the function (`mcp`, `memories`, from `faas.name`). That was
observed on this change's own CI smoke trace, against what the operation-rule
docs' table order suggests. A request that matches no route (a 404, a discovery
probe) keeps the function-named operation.

So: per-endpoint RED now comes for free in Dash0's operation views, and anything
that must address a whole **function** filters on `faas_name`, which is the same
under both namings — never on `dash0_operation_name="mcp"`:

```promql
sum by (faas_name, http_route) (increase({otel_metric_name="dash0.spans", service_name="api", service_namespace="lorekit", otel_span_kind="SERVER"}[1h]))
```

The two check rules that filtered `dash0_operation_name="mcp"` ("API — mcp
operation has stopped sending spans", "API — mcp operation elevated error rate")
must move to `faas_name="mcp", otel_span_kind="SERVER"` **before** this deploys,
or the absence rule fires two hours after the deploy and the error-rate rule
silently stops matching. The `api-health-red` and `error-hotspot-triage`
dashboards group by `dash0_operation_name` and will show routes instead of
functions.

---

## CLI usage telemetry (`@lorekit/cli`)

The CLI is strictly zero-dependency, so — like the Edge Function — it emits
OTLP/JSON directly over the global `fetch` (no `@opentelemetry/*` SDK). Each
**human-facing** command produces one `INTERNAL` span named `lorekit.cli.<cmd>`
plus one data point on the `lorekit.cli.invocations` counter, so the maintainers
can see which commands people run.

The machine-facing `hook` and `mcp` commands are **metered but not traced**: they
emit the counter data point alone, with no span, on a much tighter export budget
(`METERED_TIMEOUT_MS`, 400 ms). They fire several times per agent turn and own
stdout as their host's protocol, so a span each would be a firehose of
near-identical traces and an awaited 1500 ms export on the agent's critical path
— but leaving them silent meant the CLI's highest-volume traffic was the traffic
nobody could see. The counter carries the same identity attributes the traced
commands do. The two commands are counted at different times: `mcp` is a
long-lived stdio server, so its count fires **before** run (a post-run count on a
killed server would never report); `hook` is short-lived and counted **after**
run, so the counter can carry the health dimensions the fire reports
(`lorekit.hook.event` + `lorekit.hook.outcome`). A hook always exits 0, so those
dimensions are the only signal a broken or degrading hook (an unusable store, a
swallowed lesson-lookup error) produces.

Attributes on `lorekit.cli.*` spans + counter points (deliberately narrow — this
runs on end-users' machines, so **no path, cwd, token, endpoint, repo, or scope
string is ever attached**; see [Identity](#cli-identity) for the one
account-linkable dimension and its opt-out):

| Attribute | Example | Notes |
|-----------|---------|-------|
| `lorekit.cli.command` | `install` | Bounded: `install` \| `uninstall` \| `doctor` \| `list` \| `search` \| `show` \| `stats` \| `scopes` \| `diff` \| `tree` \| `lint` \| `dedupe` \| `obligations` \| `link` \| `migrate` \| `hook` \| `mcp` (the last two on the counter only) |
| `lorekit.cli.outcome` | `ok` | `ok` \| `failure` \| `error` — `failure` is a command that RAN and reported a negative verdict (a failing `doctor` check, a `lint` finding); `error` is a crash. Always `ok` on the metered path, which counts the invocation rather than its verdict |
| `lorekit.cli.exit_code` | `0` | Command exit code |
| `error.type` | `timeout` | Failed runs only (non-zero exit or crash). Closed set: `usage` \| `validation` \| `auth` \| `not_found` \| `conflict` \| `rate_limited` \| `timeout` \| `server` \| `network` \| `unknown`. Classified from the HTTP status / transport error `restFetch` saw, else the stderr line the command printed (matched against patterns and dropped), else a thrown error's `code`/`name`. See [CLI failure classification](#cli-failure-classification) |
| `http.response.status_code` | `403` | Failed runs only, and only when the store layer saw an HTTP response |
| `lorekit.cli.flag.<name>` | `true` | Only when set; allow-list: `global`, `project`, `deep`, `yes`, `force`, `no-hooks`, `json`, `link` |
| `lorekit.cli.hooks_mode` | `all` | `install` only. Bounded: `all` \| `read-only` \| `none` \| `custom` — which hook wiring the run resolved to (from the flag, the prompt, or the detected state). Counts the CHOICE, not the `--no-hooks` flag |
| `lorekit.hook.event` | `SessionStart` | `hook` counter only. The host hook event that fired (`SessionStart`, `Stop`, `UserPromptSubmit`, …) — a bounded set defined by the host framework |
| `lorekit.hook.outcome` | `ok` | `hook` counter only. Bounded: `ok` \| `store_unavailable` (no usable store to read/query) \| `degraded` (a store lookup threw and was swallowed; the host still got output) \| `crash` (an unexpected throw the outer guard caught). The heartbeat that makes a silently-failing hook visible |
| `user.id` | `a1b2…` / `install:9f3c…` | The LoreKit account once known, else the install id prefixed `install:` — see below |

### CLI identity

Before this existed, CLI telemetry was **unattributable by construction**: one
span per command with a command name, a flag allow-list and the runtime/OS
tuple, and nothing linking two runs. Server-side that gap does not exist (every
authenticated call lands on an edge root span carrying `auth.user_id`, and
`usage_events` records the same id), but a run that never leaves the machine —
`--offline`, the two-tier local store, `lorekit hook` — makes no request at all,
so 1000 local spans could equally be one user or a thousand.

Two ids close it, and they answer different questions:

| Attribute | Where | What it identifies |
|-----------|-------|--------------------|
| `service.instance.id` | resource | The **install**. Opaque, random, 32 hex chars, minted on first run. Same person on a laptop and in CI = two ids; two people in one container = one |
| `user.id` | span + counter point | The **account** once known, else `install:<installId>`. Mirrors the browser RUM pattern (`anon:<uuid>` upgraded in place), so a backend folding `user.id` into unique-user analytics answers "how many people", while `service.instance.id` still tells installs apart underneath |

The account id is learned, not configured: the edge REST router returns the
caller's own id in an **`X-LoreKit-User-Id`** response header, `restFetch` reads
it off any authenticated call the CLI was already making, and it is cached
locally. That cache is what lets a later **offline** run report an account and
join to server-side `auth.user_id` / `usage_events.user_id`.

Both live in `$LOREKIT_HOME/telemetry-id.json` (default
`~/.lorekit/telemetry-id.json`), beside the home-tier store. `lorekit doctor`
prints the path and both values.

Privacy invariants, enforced in `packages/cli/src/telemetry/telemetry-identity.mjs`:

- **Nothing is minted and no file is created while telemetry is disabled.** An
  opted-out user never gets a tracking id written to their disk.
- **The account cache only ever updates an existing file, never creates one.** An
  opted-out user still receives the header on every authenticated response; the
  refusal to create a file is what keeps it off their machine.
- **The install id is random**, not derived from hostname, MAC, username or path
  — so it says "these runs are one install" and nothing about who that is, and
  deleting the file genuinely resets it.
- **An id that cannot be persisted reports as no identity**, not as a fresh id
  per run. A per-run id would inflate the distinct-install count to equal the
  invocation count, which in the data is indistinguishable from that many real
  installs.

Cardinality: `user.id` rides on the counter as well as the span, so its series
count scales with real users. That is inherent to differentiating them, and it is
why no further identity dimension belongs on the metric.

**A failed command sets `STATUS_CODE_ERROR`.** A crash (`outcome=error`) and a
command that ran and exited non-zero (`outcome=failure`) both export an ERROR
span status with a message, and both carry `error.type`. `outcome` and
`exit_code` are unchanged, so a query that separates a reported verdict from a
crash keeps working on them.

<a id="cli-failure-classification"></a>
**CLI failure classification.** The span message for a non-zero exit is
`<command> failed: <error.type>[ (HTTP <status>)]`, capped at 80 characters and
built only from the command name, the closed `error.type` and a numeric status.
The free text a command prints (which can hold a lesson key, a path, a token
fragment or a scope) is matched against patterns in
`packages/cli/src/telemetry/failure.mjs` and then dropped; it is never stored or
exported. A crash keeps its `errorLabel` message (an error `code` or constructor
name, never `e.message`).

A `show` that finds nothing prints on stdout, so it names its own type:
`not_found`, when at least one store looked and none failed to. It still exits 1
and reports `outcome=failure`.

<a id="cli-failure-alert"></a>
**The failure-rate alert.** The Dash0 check rule "CLI — elevated command failure
rate" (`39cb4a7a-8b7b-46b9-b1e0-992bae19048d`, edited in the Dash0 UI or API, not
kept in this repo) fires on more than 3 faults in an hour. It adds up three
disjoint selections of `lorekit.cli.invocations`:

| `outcome` | `error.type` | Commands |
|-----------|--------------|----------|
| `error` | any | all |
| `failure` | `auth` \| `network` \| `timeout` \| `server` \| `rate_limited` | all |
| `failure` | `unknown`, or absent | all but `show`, `lint`, `doctor`, `obligations`, whose non-zero exit usually reports a result |

`usage`, `validation`, `not_found` and `conflict` failures never count. CLIs
before 1.79.3 send no `error.type`, so the rule misses a real fault in one of those
four commands on such a version. Dash0 does not anchor `=~` / `!~` matchers, so
each pattern in the rule carries `^(…)$`; without it `|unknown` matches every
value.

**Opt-out / config:**

- `LOREKIT_TELEMETRY=0` (or `off` / `false` / `no` / `disable`) disables export —
  including minting or writing any identity file.
- The cross-vendor `DO_NOT_TRACK=1` also disables it.
- `telemetry.disabled: true` in `.lorekit.json` is the committed, team-level
  opt-out (env always wins over it).
- Deleting `$LOREKIT_HOME/telemetry-id.json` resets the install identity and
  unlinks the account; the next enabled run mints a fresh install id.
- Standard `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_HEADERS` override
  the baked-in defaults.
- With no OTLP endpoint (or no auth for the default endpoint) resolvable, export
  is a no-op and the command runs with zero overhead.

The default endpoint + token live in `packages/cli/src/telemetry/telemetry.mjs` and are
**public by design** — anyone can unpack the npm tarball and read them. The token
**MUST be a Dash0 ingesting-only token** scoped to the CLI dataset (write spans,
never read/query/manage). Leave `DEFAULT_TOKEN` empty to keep default export off.

---

## Next.js server-action spans

Every mutating server action in `packages/web/src/lib/` emits an `INTERNAL`
span via the shared `withSpan` helper in `lib/telemetry.ts`.
Auto-instrumentation from `@vercel/otel` already covers the HTTP server boundary
and the outbound Supabase fetch calls; the custom spans add business context
(org IDs, invite types, token permissions) to those auto-instrumented trees.

### Org lifecycle (`lib/orgs.ts`)

| Span name | Key attributes |
|-----------|---------------|
| `lorekit.org.create` | `lorekit.org.slug`, `lorekit.org.id` (on success) |
| `lorekit.org.rename` | `lorekit.org.id` |
| `lorekit.org.delete` | `lorekit.org.id` |
| `lorekit.org.member.remove` | `lorekit.org.id` |
| `lorekit.org.member.change_role` | `lorekit.org.id`, `lorekit.org.member.role` |
| `lorekit.org.leave` | `lorekit.org.id` |

### Invite lifecycle (`lib/org-invites.ts`)

| Span name | Key attributes |
|-----------|---------------|
| `lorekit.org.invite.member` | `lorekit.org.id`, `lorekit.invite.role`, `lorekit.invite.type` (`email`\|`handle`), `lorekit.invite.id` (on success) |
| `lorekit.org.invite.revoke` | `lorekit.invite.id` |
| `lorekit.org.invite.accept` | `lorekit.invite.id` |
| `lorekit.org.invite.decline` | `lorekit.invite.id` |

### API token management (`lib/token-mint.ts`, `lib/tokens.ts`)

The `lorekit.api_token.generate` span is emitted from `lib/token-mint.ts`'s `mintToken` —
the `server-only` mint core shared by both callers: `lib/tokens.ts`'s `generateToken`
action (dashboard "Generate token" button, revalidates on success) and `lib/first-token.ts`'s
`resolveFirstToken` (the `/lore` first-sign-in auto-mint, which runs during a Server
Component render and must never revalidate). `lorekit.api_token.origin` tells the two
apart in telemetry rather than guessing from auth tier.

| Span name | Key attributes |
|-----------|---------------|
| `lorekit.api_token.generate` | `lorekit.api_token.permissions`, `lorekit.api_token.origin` (`onboarding`\|`dashboard`), `lorekit.api_token.id` (on success), `lorekit.api_token.limit_reached` (when cap is hit) |
| `lorekit.api_token.revoke` | `lorekit.api_token.id`, `lorekit.api_token.prefix` |

On **any RPC/DB failure** the span also carries:

| Attribute | Value |
|-----------|-------|
| `error.type` | The error class (e.g. `SupabaseRpcError`, `SupabaseInsertError`) |
| Span status | `ERROR` with `{ErrorClass}: {message}` |

A structured error log record carrying `exception.type`, `exception.message` and
`exception.stacktrace` is emitted as an OTLP log record linked to the span (see
[Logs](#logs)), with a JSON copy on stderr that carries `trace_id` + `span_id`.

---

## Invite-email span

The org-invite email send (`packages/web/src/lib/invite-email.ts`) is a
deliberately **non-throwing** side effect — it swallows every failure so a bad
key or unverified domain can't break the invite. That makes telemetry the *only*
way to see a failed or skipped send, so it carries an explicit span even though
`@vercel/otel` already auto-instruments the outbound Resend `fetch`.

```
lorekit.invite.email.send   (INTERNAL — one per email-invite send attempt)
```

| Attribute | Example | Notes |
|-----------|---------|-------|
| `lorekit.invite.role` | `member` | Role the invitee was offered |
| `lorekit.invite.email.outcome` | `sent` | Bounded: `sent` \| `skipped_no_recipient` \| `skipped_no_api_key` \| `error` |
| `lorekit.invite.email.status_code` | `422` | Only on a non-2xx Resend response |

On failure the span sets `ERROR` status and emits a structured error log record
(not `span.recordException()` which uses the deprecated Span Event API — see
[spans.md §"Recording exceptions"](https://github.com/dash0hq/agent-skills/blob/main/skills/otel-instrumentation/rules/spans.md)).
The
recipient email and org name are deliberately **not** attributed (PII). Group by
`lorekit.invite.email.outcome` in Dash0 to watch send health; a rising `error`
rate means the Resend key/domain needs attention.

## Product events (`lib/analytics/track.ts`)

Typed browser events for product surfaces, emitted through the one `track()`
wrapper. Attributes use the `lorekit.*` namespace.

### Global

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `command_palette.opened` | The palette overlay was shown | `lorekit.command_palette.trigger` |
| `command_palette.command_selected` | A command was executed | `lorekit.command.id`, `lorekit.command.source`, `lorekit.command.group` (optional — omitted when the command has no group) |
| `install_command.copied` | A visitor copied a shell command | `lorekit.install_command.id`, `lorekit.install_command.surface`, `lorekit.install_command.succeeded` |
| `ui.button_click` | A `Button`/`IconButton` carrying an `analyticsId` was clicked | `lorekit.ui.button_id`, `lorekit.ui.button_variant`, `lorekit.ui.button_size` (both optional) |

### Content (`/blog`, and the home page `/`)

Emitted by `components/content/ReadingTelemetry.tsx` (the pure model is
`lib/analytics/reading.ts`). The home page mounts the same component with
`lorekit.content.type=landing` and `lorekit.content.slug=home`, measured against
the hero-to-closing-card wrapper, with the section heading ids from
`components/landing/sections.ts` (`hero-title`, `live-demo`, `learning-loop`,
`how-it-works`, `what-you-get`, `where-lore-lives`, `limitations`,
`get-started`). Blog and home page therefore share one schema: split them with a
group-by on `lorekit.content.type`. `docs` and `learn` exist in the type but are
not mounted yet.

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `content.scroll_depth` | A reader crossed 25/50/75/100 % of an article | `lorekit.content.type`, `lorekit.content.slug`, `lorekit.content.depth_percent` |
| `content.section_read` | A reader left a section after dwelling in it | `lorekit.content.type`, `lorekit.content.slug`, `lorekit.content.section.id`, `.section.dwell_ms`, `.section.dwell_bucket`, `.section.index` (omitted when the heading is not in the TOC) |
| `content.read` | End-of-page-view reading summary (one per view) | `lorekit.content.type`, `lorekit.content.slug`, `.max_depth_percent`, `.engaged_ms`, `.engaged_bucket`, `.sections_read`, `.completed`, `.top_section.id` (optional) |

### Home page (`landing.*`)

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `landing.cta_clicked` | A link on the home page was followed (click or middle-click), via `components/landing/LandingLink.tsx` | `lorekit.landing.cta` (`get-token`/`offline-guide`/`sign-in`/`docs`/`blog`/`github`), `lorekit.landing.placement` (`header`/`hero`/`get-started`) |
| `landing.demo_tab_selected` | A visitor picked a use case in the live demo (the auto-playing first tab is not counted) | `lorekit.landing.demo_tab` (`self-healing`/`promotion`/`pr-review`) |

`cta` is the visitor's INTENT, not the link text: the hero asks "hosted or
offline?" right under the install command, so `get-token` vs `offline-guide`
from `placement=hero` is the page's direct read on which path people want — read
it next to `install_command.copied` (`landing-hero` / `landing-get-started`).
The header is shared with `/login`; filter on `page.url.path` to keep only the
home page. The home-page funnel is therefore: page view → `content.scroll_depth`
milestones → `content.section_read` per section → `install_command.copied` /
`landing.cta_clicked`.

### Lore Explorer (`lore.*`)

Everything a reader touches on `/lore` is their own content — a scope, a label,
a memory key, a search term — so **no `lore.*` attribute carries any of it**.
The derivations that reduce each to something bounded live in the pure
`lib/analytics/lore-events.ts` (with `lore-events.spec.ts` pinning them): a
scope becomes its TYPE, a filter becomes its FIELD, a search becomes its
LENGTH, a cluster becomes a size BUCKET. Read that module before adding an
attribute here.

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `lore.memory_opened` | A memory was selected into the detail panel | `lorekit.lore.memory.surface` (`lore-list`/`lore-cluster`/`lore-keyboard`/`command-palette`/`header-recents`/`lore-connection`/`insights-graph`), `.scope_type`, `.index` (optional) |
| `lore.memory_closed` | The detail panel was dismissed | `lorekit.lore.memory.close_reason` |
| `lore.memory_content_tab` | Preview ⇄ Edit inside the panel | `lorekit.lore.memory.content_tab`, `.content_tab_source` (`click`/`shortcut`) |
| `lore.memory_edit` | An edit was saved or discarded | `lorekit.lore.memory.edit_action`, `.edit_outcome` (saves only), `.changed_value`, `.changed_tags`, `.changed_ttl` |
| `lore.memory_archive_toggled` | A memory was archived or restored | `lorekit.lore.memory.archive_action`, `.archive_outcome` |
| `lore.memory_panel_resized` | The desktop detail panel's width was changed (one event per drag, key press-and-hold, or reset) | `lorekit.lore.memory.panel_resize_source` (`drag`/`keyboard`/`reset`), `.panel_viewport_percent` (number: share of the viewport the panel now covers) |
| `lore.filter_changed` | Any filter-bar mutation, age/activity thresholds included | `lorekit.lore.filter.action`, `.field` (optional), `.operator` (optional), `.count`, `.retention_count` |
| `lore.status_changed` | Active / Archived / Expiring | `lorekit.lore.status` |
| `lore.sort_changed` | The list order was picked (Newest / Most chosen / Recent read) | `lorekit.lore.sort` (`created_at`/`opened_count`/`last_opened_at`) |
| `lore.search_committed` | The debounced search settled | `lorekit.lore.search.length` |
| `lore.scope_selected` | A scope chip or Browse-all row was picked | `lorekit.lore.scope.type`, `.source` (`strip`/`browse-all`) |
| `lore.range_changed` | Any of the FIVE controls that write `?range=` | `lorekit.lore.range.preset`, `.source`, `.span_days` (omitted when unbounded) |
| `lore.panel_toggled` | A disclosure opened or closed | `lorekit.lore.panel.name` (`activity`/`instruments`/`duplicate-clusters`/`scope-browser`), `.open` |
| `lore.view_changed` | A panel swapped its body | `lorekit.lore.view.panel`, `.name` (`charts`/`heatmap`/`matrix`/`timeline`) |
| `lore.instrument_used` | A matrix axis/cell or a timeline brush | `lorekit.lore.instrument.name`, `.action`, `.field` (axis changes only) |
| `lore.cluster_selected` | A duplicate cluster drove the list, or was cleared | `lorekit.lore.cluster.action`, `.size_bucket` (selects only) |
| `lore.results_paged` | "Load more" appended a page | `lorekit.lore.results.page` |

Three of these are load-bearing in a way a name does not convey:

- **`surface` on `lore.memory_opened`.** A row click, an arrow-key walk, a
  cluster member, the palette and the header dropdown were previously
  indistinguishable — the page emitted `ui.button_click` for its buttons and
  nothing at all for the memories, which is the gap this family closes. The
  parameter is REQUIRED on `openLessonById`, so a future opener costs a type
  error rather than arriving unattributed.
- **`close_reason`.** Most closes are not a reader dismissing anything: the
  Explorer folds the panel on every filter, scope and status change, because the
  open memory may not survive the new predicate. Counting those as dismissals
  would make the panel look abandoned when it was taken away.
- **`source` on `lore.range_changed`.** Five controls write one param (the
  preset rail, the calendar, its own presets, a heatmap cell, the timeline
  brush). Without the source the event says the window moved and nothing about
  which affordance earns its place.

### Insights (`insights.*`)

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `insights.range_changed` | An Insights window moved (`page` = the visual page's one window) | `lorekit.insights.range.section` (`agent-activity`/`scope-consumption`/`page`), `.preset`, `.span_days` (optional) |
| `insights.utility_quadrant_selected` | A utility quadrant was opened or closed | `lorekit.insights.utility.quadrant`, `.selected` |
| `insights.utility_prompt_copied` | A grooming prompt reached the clipboard | `lorekit.insights.utility.quadrant`, `.entry_count`, `.succeeded` |
| `insights.scope_opened` | A row handed off to the Explorer | `lorekit.insights.scope.type`, `.source` |
| `insights.recall_flow_view_changed` | The visual page's recall flow swapped between chart and table | `lorekit.insights.recall_flow.view` (`chart`/`table`) |

`insights.range_changed` names its SECTION because the page deliberately carries
two independent windows (see `InsightsPage.tsx`); a bare preset could not say
which one a reader moved. The flag-gated visual page (`insights-visual`) has a
single window, reported as `page`. `insights.scope_opened` is the only evidence that the
leaderboard's and the grid's "pick a row to open it in the Explorer" promise is
ever taken.

`install_command.copied` exists because copying `npx @lorekit/cli install` is the
strongest intent signal a logged-out visitor can produce short of authenticating
— and, since the CLI works offline with no account, it is a route to *using* the
product that leaves no other trace on the website at all. Without it, a visitor
who read the page, took the command and went to their terminal is
indistinguishable from one who bounced.

It records failures as well as successes (`succeeded=false`). A denied clipboard
— insecure context, hardened browser, dismissed permission prompt — makes the
button silently do nothing, and counting only successes would render that as a
lack of interest rather than a broken affordance.

Both the command and the surface are reported as **bounded ids**, never the
command string: `CopyCommand` takes arbitrary text, which would become unbounded
the moment a call site interpolates into it.

### Feature flags (`feature_flag.*`)

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `feature_flag.exposed` | A user reached a flag-gated surface, in either arm (once per mount, from the flag's resolver) | `feature_flag.key`, `feature_flag.result.variant`, `feature_flag.result.reason` (`static`/`split`/`override`) |

The semantic-convention names rather than `lorekit.*`, because one event is one
evaluation's outcome — what those names describe — and the server-side span hook
uses the same three. Every RUM signal additionally carries
`feature_flag.<flagKey>` (variant) and `lorekit.feature_flag.reason.<flagKey>`;
see `docs/feature-flags.md` § Running an experiment.

### Settings (`settings.*`)

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `settings.display_name_saved` | Settings → User saved the display name (`DisplayNameForm.tsx`), on success and on failure | `lorekit.settings.display_name.outcome` (`success`/`error`), `.cleared` (the field was saved empty), `.error_code` (failures only — `authErrorCode`'s bounded Supabase code, never the message) |

The email change on the same page is an auth flow and reports through the
`auth.*` events below (`auth.method = email_change_settings`); the password
form does too (`password_change_settings`).

---

## Browser auth events (`auth.*`)

Every authentication surface in the dashboard emits a discrete RUM event through
`packages/web/src/lib/auth-telemetry.ts`. Three event names, one bounded
`auth.method` on each:

| Event | Emitted when | Attributes |
|-------|--------------|------------|
| `auth.option_selected` | The visitor picked a route — any control that moves them onto one, counted at most once per document. The controls are enumerated under ["Selection vs attempt"](#selection-vs-attempt) rather than repeated here, so the two cannot drift | `auth.method`, `auth.intent` |
| `auth.attempt` | The visitor commits to a path — before the network call, and **before** an OAuth redirect navigates the page away | `auth.method`, `auth.intent` |
| `auth.success` | A session exists (or the step completed: reset email sent, password changed) | `auth.method`, `auth.intent` |
| `auth.failure` | The provider rejected the attempt. Severity `WARN`, not `ERROR` — a mistyped password is the system working | `auth.method`, `auth.intent`, `auth.error_code` |

`auth.method` is one of `github_oauth`, `email_password`, `email_password_signup`,
`email_otp`, `email_confirmation`, `password_reset_request`,
`password_reset_complete`, `password_change_settings`, `email_change_settings`.
`email_change_settings` (Settings → User, `EmailChangeForm.tsx`) emits
`auth.pending` rather than `auth.success` when the request succeeds, because the
address only changes once the emailed link is opened.

### Signing up vs signing in

`auth.method` alone does not answer "are people registering or returning?" — it
takes a reader who already knows that `email_password_signup` is registration and
`password_reset_complete` is not. `auth.intent` encodes that once:

| `auth.intent` | Methods |
|---------------|---------|
| `signup` | `email_password_signup`, `email_confirmation` |
| `login` | `email_password` |
| `login_or_signup` | `github_oauth`, `email_otp` |
| `recovery` | `password_reset_request`, `password_reset_complete` |
| `account_management` | `password_change_settings`, `email_change_settings` |

`login_or_signup` is not a hedge. Both of those paths create an account when
there is none and sign the visitor in when there is, and **the browser cannot
know which will happen before it happens**. Collapsing them into either bucket
would be a guess presented as a fact, in the one place the distinction matters
most — GitHub OAuth is the primary CTA.

The answer comes from the server instead. `/api/auth/callback` holds the Supabase
user record, so it sets `auth.outcome` on its `lorekit.auth.callback` span (and
in the `auth.callback.success` log record):

| `auth.outcome` | Meaning |
|----------------|---------|
| `account_created` | `last_sign_in_at` is within 10s of `created_at` — this callback registered the account |
| `returning_sign_in` | The account predates this sign-in |
| `unknown` | A timestamp was missing, unparseable, or ordered nonsensically |

The rule is the pure `classifyAuthOutcome` in `packages/web/src/lib/auth-outcome.ts`.
All three paths land on that route and are classified by the same rule, but the
rule can only separate them on **one** of the three, and reading the attribute
as if it separated all three is the mistake this paragraph exists to prevent:

| Path | What `auth.outcome` says on a first sign-in | Why |
|------|---------------------------------------------|-----|
| `github_oauth` | `account_created` | The insert and the sign-in happen in the same callback, well inside the 10s tolerance |
| `email_otp` (magic link to a new address) | `returning_sign_in` | The account is created when the link is **requested** (`shouldCreateUser: true`, `LoginButton.tsx`); the sign-in only happens when the visitor opens their inbox |
| `email_confirmation` | `returning_sign_in` | `signUp` creates the account, and the confirmation link is opened minutes or hours later |

The two email paths put a human round-trip between `created_at` and
`last_sign_in_at`, so they fall outside a tolerance that exists to absorb write
skew, not inboxes. That is not a bug in the rule — a callback holding only those
two timestamps genuinely cannot tell a confirmation click from a sign-in a week
later — it is the limit of what the rule is allowed to claim.

`unknown` is a real bucket and must stay countable — folding it into
`returning_sign_in` would understate signups by exactly the cases the data is
least sure about.

**So: count acquisition per path, and never infer a signup from
`auth.method = github_oauth`.**

- **OAuth** — `auth.outcome = account_created` on the server. This is the one
  path where the attribute is the acquisition count.
- **Email confirmation** — the `auth.success` event with
  `auth.method = email_confirmation` (`auth.intent = signup`), emitted on
  `/welcome`. Its server-side `auth.outcome` will say `returning_sign_in`; do
  not add the two together.
- **Magic link** — `auth.intent = login_or_signup` is as far as the data goes
  today. A first-time magic-link visitor is not separable from a returning one
  by either signal, so report that population as unresolved rather than
  assigning it to a side.

### Selection vs attempt

`auth.option_selected` and `auth.attempt` are different steps and both are needed:
selecting is "showed interest in this route", attempting is "handed over
credentials". The gap between them is the form-abandonment rate.

Every control that moves the visitor onto a route reports it: the GitHub button,
the first focus of the email field (the email form is on screen from the start,
so reaching for it is the pick — it used to be a "Continue with email" button),
the "Create account" / "Sign in" tabs, the in-panel switches between the password
and magic-link forms, and the return from the "confirm your email" screen. A
route counted only when it was picked from the landing state would be counted
differently depending on which door the visitor came through.

Since PR #739 (2026-11-08) the email route's selection fires on focus, not on a
click through a provider-choice screen, so expect a step change in
`email_password` / `email_password_signup` selections from that date.

**A route is selected at most once per document.** The login page's panels can be
toggled back and forth, and every switch is the same visitor showing the same
interest, so `LoginButton` emits each `auth.method` only on its first selection
in that document. Read `option_selected` as *visitors who tried this route* and
`attempt` as *submissions*, which do repeat on a retry — so the gap is the share
of interested visitors who never submitted, not a difference of two like counts.

They exist because two of the three options on the login page were pure local
state changes — they swap a panel, make no network call, and emitted nothing. So
"how many people even tried the email route?" was unanswerable: a visitor who
opened the form, read it and left was indistinguishable from one who never
touched it. Only submissions were visible, which measures the bottom of the
funnel and calls it the top.

On the GitHub path the two coincide (there is no form in between to abandon), and
both are emitted anyway so every option is comparable at the selection step.

`auth.error_code` is Supabase's `code` (`invalid_credentials`,
`email_not_confirmed`, …), falling back to the error `name`, then `unknown`. The
error **message** is deliberately never reported: it is prose, it is localised,
and it can embed the address that was typed — unbounded and PII-bearing, the two
things a grouping key must not be.

**One exception: `email_send_failed`.** A broken mailer (bad SMTP credentials, a
DNS record the sending domain needs but doesn't have, an unreachable relay)
never gets a `code` from GoTrue, and `name` is the same generic `AuthApiError`
every other server-side auth fault carries — so without a special case, the one
failure class an operator most needs to alert on independently was indistinguishable
from any other API error. `isEmailSendFailure` (`lib/auth-email-failure.ts`)
recognises it from the message's stable `"Error sending … email"` prefix — the
one part of the message that is neither prose nor PII — shared with
`friendlyAuthError`'s user-facing copy so the two can never classify the same
error differently.

**Signup can also succeed at the API layer and still never notify anyone.**
When the project requires confirmation, `email_password_signup` reaches a third
branch that emits neither `auth.attempt`'s failure nor its success (see below)
— by design, since Supabase returns the identical response for a brand-new
signup and a resubmission to an already-registered address, and reporting
success there would leak that distinction. That symmetry is also exactly what
made a delivered-nowhere signup invisible: the API call itself succeeded, so
`reportAuthFailure` never ran, and nothing else was watching. `reportAuthPending`
(`auth.pending`, `LoginButton.tsx`) closes that gap without breaking the
symmetry — it fires identically for both cases, proving only that a signup
reached this state. Paired against `auth.success` for
`auth.method = email_confirmation` (`WelcomeContent.tsx`, emitted when the link
is actually opened), a sustained gap — many pending, few completions, over a
window wider than a normal inbox-checking delay — is the regression signal for
a mailer that is silently failing every delivery: the signal this funnel had no
way to surface before, and the one a misconfigured DNS record on the sending
domain trips first.

The funnel is `auth.attempt` minus `auth.success`, grouped by `auth.method` — for
every method that emits both. Four do not, in different directions, so read
those rows differently:

- `github_oauth` emits an attempt and never a success, so its subtraction is
  always its full attempt count, not a drop-off.
- `email_confirmation` emits a success and never an attempt (`WelcomeContent.tsx`
  is the only call site), so its subtraction is *negative* — the matching intent
  was recorded on the signup page one document earlier, as
  `email_password_signup`.
- `email_password_signup` emits an attempt on every submission and, on the two
  branches that terminate in this document, `data.session` → success or
  `signUpError` → failure — so its plain subtraction still overstates
  drop-off by every confirmation-pending signup, which is neither. When the
  project requires confirmation, the attempt instead ends on the "check your
  inbox" screen emitting `auth.pending` (see below), so read this row as
  `attempt − success − pending` for the true abandonment/error count, and
  `pending` on its own — compared against `email_confirmation` successes on
  `/welcome` — as the signal for a mailer that accepted the signup and never
  delivered it.
- `email_change_settings` (Settings → User) emits an attempt, then `auth.pending`
  when Supabase accepts the request — the address only changes once the
  emailed link is opened, in a later document — so read it as
  `attempt − pending − failure`, never `attempt − success`. Its `auth.success`
  fires only if Supabase applies the change immediately, which current GoTrue
  does for anonymous users alone.

Three paths deliberately emit no `auth.success`:

- **GitHub OAuth** — success is a redirect to a new document, so the page that
  would report it is already gone. Arrival at the destination is the evidence.
- **The "confirm your email" screen** — no session exists yet, and Supabase
  routes an already-registered address down the same branch. Counting it as a
  success would overstate signups *and* leak the distinction the screen exists
  to hide, so it emits the neutral `auth.pending` instead (identically for
  both cases, preserving that symmetry) — see `reportAuthPending` in
  `lib/auth-telemetry.ts`. That path completes as `email_confirmation` on
  `/welcome`.
- **The email-change request** (`EmailChangeForm.tsx`) — the account still has
  its old address until the confirmation link is opened, so it emits
  `auth.pending`. Completion is visible on the return to `/settings/user`, not
  as a browser auth event.

> **These used to be signal attributes, and must never go back to being any.**
> The surfaces previously called `addSignalAttribute('auth.method', …)`, which
> attaches a value to *every signal for the rest of the page load*. One click on
> "Continue with GitHub" therefore labelled 538 `browser.web_vital` events across
> 38 sessions; a failed sign-in followed by a switch to "Create an account"
> emitted `auth.method=email_password_signup` next to the previous attempt's
> `auth.password_error_code=invalid_credentials`, a combination the backend
> cannot produce and which read as a signup bug that did not exist; and because
> the function appends rather than replaces (the property `dash0-rum.ts`
> documents for `user.id`), a retry shipped several entries for one key. An
> attribute describes the signal it rides on — use `sendEvent` for a thing that
> happens at an instant.

**Renamed:** `auth.password_error_code` / `auth.otp_error_code` are now one
`auth.error_code`. The method is already on the event, so the per-surface prefix
carried nothing.

---

## Resource attributes

All signals carry these resource attributes:

| Attribute | Value |
|-----------|-------|
| `service.namespace` | `lorekit` |
| `service.name` | `api` (Edge Functions), `web` (Next.js), or `cli` (CLI) |
| `service.version` | Git SHA (`VERCEL_GIT_COMMIT_SHA`) or `unknown`; the package version for the CLI |
| `deployment.environment.name` | `production` / `preview` / `development` / `local`; the CLI omits it unless overridden. An explicit `DEPLOYMENT_ENVIRONMENT` env var overrides the ambient value on the CLI and the edge (used by `scripts/telemetry/emit-correlated-trace.mts` and the smoke jobs to stamp `test` — see below); `web` does **not** read it, and derives the value from `VERCEL_ENV` **cross-checked against `NODE_ENV`** — see below. On the edge it is set per Supabase project by `deploy.yml` — see below. |

### The edge's environment is set by the deploy pipeline, not inferred

`resolveDeploymentEnv()` (`_shared/telemetry/otel.ts`) reads `DEPLOYMENT_ENVIRONMENT`, then
falls back to `VERCEL_ENV`, then to `'local'`. **A Supabase project has neither
variable by default** — `VERCEL_ENV` exists only inside Vercel's build and
runtime — so with nothing set, both the preview and the production Supabase
projects reported `deployment.environment.name=local`, and edge traffic from the
two was indistinguishable in Dash0.

`deploy.yml` therefore sets the secret explicitly, in each half's *"Tag deploy in
Dash0"* step: `production` in `deploy-production` (a `preview` value
was set by the retired `deploy-preview` job). Set on **every** deploy rather than once by hand, so a
project restored from a snapshot — or one whose secrets were cleared — self-heals
on the next promotion instead of quietly reverting to `local`.

The value is `preview`, not `staging`, to match the vocabulary already used by
the GitHub environment names, the web side's `VERCEL_ENV` mapping, and the
bounded list in the table above. A second spelling for one environment would
fragment every query that filters on it.

Setting the secret by hand (`supabase secrets set DEPLOYMENT_ENVIRONMENT=preview
--project-ref …`) is still useful to make it take effect before the next deploy.
It does not affect the smoke jobs: the per-request
`X-LoreKit-Deployment-Environment: test` header takes precedence over the
resource value, so smoke traffic stays tagged `test`.

### `web` never reports `production` from a dev server

`VERCEL_ENV` is a value, not a proof of where the process runs: `vercel env pull`
writes it — `VERCEL_ENV=production` included — into a local `.env.local`, which
`next dev` then loads like any other env file. Left unchecked, a laptop stamps
every span and RUM event `deployment.environment.name=production`.

That is not hypothetical. A local Turbopack dev server's `ENOENT … .next/server/
app/(auth)/login/page/app-build-manifest.json` failures once pushed the
production `web` SERVER error ratio to 12 % and fired the "Web — high backend
error rate" check rule, while the deployed site was healthy.

So both emitters resolve the tag through one shared pure module,
[`packages/web/src/lib/otel-deployment-env.ts`](../packages/web/src/lib/otel-deployment-env.ts)
(server: `src/instrumentation.ts`; browser: `src/lib/dash0-rum.ts`):

- `NODE_ENV === 'production'` — a real `next build` output, as served by every
  Vercel production and preview deployment. `VERCEL_ENV` is mapped straight
  through. A local `next build && next start` also sets `NODE_ENV=production`,
  so it lands in this branch too: run against a pulled `VERCEL_ENV=production`
  it still reports `production`. That residual is accepted deliberately —
  `otel-deployment-env.ts` documents why gating additionally on `VERCEL` would
  not close it, and `next dev` is the case that caused the incident.
- anything else — a dev server. The result is narrowed to `development` (what
  `vercel dev` genuinely is) or `local`, **never** `production` / `preview`.
  The two outcomes are not equally loud:
  - a claimed `production` / `preview` is **clamped** to `local`, and a one-time
    `console.warn` names the value that was dropped so the developer can clear
    `VERCEL_ENV` out of their local env files.
  - a claimed `development` — what `vercel env pull` writes by default — is
    reported as `development` **silently**: nothing was clamped, so there is
    nothing to warn about, and the dev server's telemetry sits alongside the
    Vercel Development deployment rather than under `local`.

An unrecognised `VERCEL_ENV` (a typo, `staging`, …) falls back to `local` rather
than being passed through, so it can never invent a new environment in Dash0.

### Smoke / test runs are tagged `deployment.environment.name=test`

Every smoke suite in the pipelines (`deploy.yml` smoke-production, `ci.yml` integration) sets `DEPLOYMENT_ENVIRONMENT=test`, so
all synthetic smoke telemetry filters apart from real traffic in Dash0 — even the
production smoke, which runs against the production deployment. It reaches all
three emitters through one knob:

- **CLI** (`install`, `doctor --deep`): `resolveDeploymentEnvironment` reads
  `DEPLOYMENT_ENVIRONMENT` and stamps the CLI's own resource.
- **Edge** (`api` — every REST/MCP request a smoke makes): the client forwards
  the value as the `X-LoreKit-Deployment-Environment` request header — the CLI's
  `restFetch` does it automatically from the same env var, and the REST/MCP smoke
  specs send it via `testRunHeaders` (`packages/smoke-tests/src/smoke-telemetry.ts`).
  `traceRequest` applies it to that request's span batch as
  `deployment.environment.name`. The edge's own `deployment.environment.name` is a
  per-deployment resource attribute it cannot change per request, so the header is
  the seam that lets a smoke request against a production isolate still report
  `test`.

The edge honours **only** the synthetic values `test` and `test-baseline` (the
CLI release probe's control arm) from the header (an allowlist in `resolveEnvironmentOverride`): a caller can mark its own traffic as
synthetic but can never relabel itself `production`/`preview`, and no auth,
tenancy, limit, or behaviour depends on the tag — it is observability only.
`release.yml`'s `doctor --telemetry` ingest probe is tagged `test` the same way.

---

## Setup

### Edge Function (Deno)

Add two Supabase secrets:

```bash
supabase secrets set \
  OTEL_EXPORTER_OTLP_ENDPOINT=https://ingress.europe-west4.gcp.dash0-dev.com \
  OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <DASH0_AUTH_TOKEN> \
  --project-ref pqokxlhvnosogizsjztg
```

Then redeploy: `pnpm nx fn:deploy supabase`

The same two secrets carry spans, metrics and `span.log()` records.

### Next.js server (Vercel)

Add to Vercel → Settings → Environment Variables:

```
OTEL_EXPORTER_OTLP_ENDPOINT   https://ingress.europe-west4.gcp.dash0-dev.com
OTEL_EXPORTER_OTLP_HEADERS    Authorization=Bearer <DASH0_AUTH_TOKEN>
```

`VERCEL_GIT_COMMIT_SHA` and `VERCEL_ENV` are injected automatically by Vercel.

The same two variables carry traces and `logger.*` log records; the log pipeline
is only registered when `OTEL_EXPORTER_OTLP_ENDPOINT` (or
`OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`) is set.

### Browser RUM

Add to Vercel → Environment Variables (all environments):

```
NEXT_PUBLIC_DASH0_OTLP_ENDPOINT   https://ingress.europe-west4.gcp.dash0-dev.com
NEXT_PUBLIC_DASH0_AUTH_TOKEN      <ingesting-only-token>
NEXT_PUBLIC_SUPABASE_PROJECT_REF  pqokxlhvnosogizsjztg
```

> **Security:** `NEXT_PUBLIC_DASH0_AUTH_TOKEN` is embedded in the browser bundle. Create a **separate** auth token in Dash0 with **Ingesting only** permissions, scoped to the `lorekit` dataset.

After adding variables, **Redeploy** in Vercel — `NEXT_PUBLIC_*` vars are baked into the bundle at build time.

### CLI (`@lorekit/cli`)

The token is **not committed to git** — it is injected into the published tarball
at release time from a GitHub Actions secret, so it can be rotated without a code
change. The endpoint (`DEFAULT_ENDPOINT`) and dataset (`DEFAULT_DATASET`, now
`default`) are committed defaults in `packages/cli/src/telemetry/telemetry.mjs`.

**Dataset precedence** (highest first): an explicit `Dash0-Dataset` passed via
`OTEL_EXPORTER_OTLP_HEADERS` is preserved and never overwritten; otherwise
`DASH0_DATASET`; otherwise the `default` fallback. The edge functions
(`_shared/telemetry/otel.ts`) follow the same order.

> **Note:** the CLI `service.name` was `lorekit-cli` before this and is now `cli`
> (aligning with the namespace-grouped `api` / `web` / `mcp` names). This is a
> rename, not an alias — CLI telemetry emitted before and after the change lives
> under two distinct `service.name` values in Dash0. Query `service.namespace = lorekit`
> to see the CLI across both, or union `service.name in (cli, lorekit-cli)` for history.

1. Create a Dash0 token with **Ingesting only** permissions (it can `POST` spans
   but cannot read, query, or manage anything — same reasoning as the browser
   `NEXT_PUBLIC_DASH0_AUTH_TOKEN` above; it is public once published).
2. Add it under **Settings → Secrets and variables → Actions** as the repository
   secret **`LOREKIT_TELEMETRY_TOKEN`**.

The `publish-cli` job in `.github/workflows/release.yml` runs
`scripts/telemetry/inject-telemetry-token.mjs`, which rewrites the committed-empty
`src/telemetry-token.mjs` with the secret just before `npm publish`. Run bare, a
missing secret is a **silent no-op** and the CLI publishes emitting nothing — the
exact failure that goes unnoticed for days. Pass `--require` to make that a failed
release instead; the local, flagless invocation keeps the forgiving behaviour on
purpose. `--require` (and a post-injection `doctor --telemetry` probe) is wired
into the job — see **Wiring the export gate into CI** below for the exact steps.

**Auth-header priority at runtime** (highest first): `OTEL_EXPORTER_OTLP_HEADERS`
→ `LOREKIT_TELEMETRY_TOKEN` (bare bearer via env — handy for local testing) →
the baked-in token. End users can opt out entirely with `LOREKIT_TELEMETRY=0` or
`DO_NOT_TRACK=1`, or point the CLI at their own collector with
`OTEL_EXPORTER_OTLP_ENDPOINT` / `_HEADERS`.

---

## Verifying telemetry

### Edge Function
After a `memory.write` call, check Dash0 → Explore → filter `service.name = mcp` and `service.namespace = lorekit`.

### CLI

`lorekit doctor --telemetry` is the direct answer to "is the export still
working?". It resolves the same credential a real command would, POSTs one probe
span named `lorekit.cli.doctor.telemetry_probe` to the OTLP endpoint, and **exits
non-zero unless the collector accepted it** — a revoked token, a moved endpoint,
or a build with no credential at all are each a hard failure with its own
message. It is a *focused* run: it skips the skill, backend and scope checks, so
its exit code answers exactly one question and nothing else.

```bash
LOREKIT_TELEMETRY_TOKEN=<ingesting-only token> npx @lorekit/cli doctor --telemetry
```

Probe spans carry `lorekit.telemetry.probe=true` — exclude that attribute when
measuring CLI adoption, or these synthetic runs inflate the numbers.

A plain `lorekit doctor` reports the export as an **info** line only (endpoint,
plus where the credential came from) and never fails on it: an end user who opted
out, or who simply has no phone-home configured, does not have a broken install.

This gate exists because `exportInvocation` swallows transport errors by design —
without an explicit probe, a dead export path has no failure signal anywhere. The
scheduled workflow that runs it is `.github/workflows/telemetry-smoke.yml` — see
**Wiring the export gate into CI** below.

After running `lorekit doctor` (with `DEFAULT_TOKEN` set, or `OTEL_EXPORTER_OTLP_*` exported), check Dash0 → Explore → filter `service.name = cli` and `service.namespace = lorekit`. Group by `lorekit.cli.command` to count across `install`, `doctor`, `list`, `scopes`, `diff`, and the other human-facing commands.

### Wiring the export gate into CI

The flag, the probe and the `--require` guard all work on their own; the two CI
touch-points below are what make the gate run automatically instead of only when
someone remembers. Both are committed — the workflow files themselves are the
source of truth, so consult them directly rather than a copy here.

**1. `release.yml` → `publish-cli` job.** The *Inject telemetry token* step runs
`inject-telemetry-token.mjs --require`, followed by a `doctor --telemetry` probe
of the injected token. `--require` turns a missing secret into a failed release
(a telemetry-blind tarball must never ship silently); the probe then proves the
injected token is actually accepted, so a revoked credential is caught before
publish rather than by someone noticing a flat dashboard days later.

**2. `.github/workflows/telemetry-smoke.yml`.** A release-time check only covers
release days; a token revoked on a quiet Tuesday goes unnoticed until the next
publish. This runs the same `doctor --telemetry` gate on a schedule (plus
`workflow_dispatch` and pushes to `main` touching the export path) and, on
failure, notifies through the same `discord-notify` / `dash0-notify` composite
actions `release.yml` and `deploy.yml` use. No new secret — `LOREKIT_TELEMETRY_TOKEN`
is the one the release job and `emit-trace.yml` share. It runs the CLI from
source (zero-dependency, no install) and probes from `$RUNNER_TEMP` so a
committed `.lorekit.json` can never opt the gate out of its own check.

### Browser
Open Chrome DevTools → Network → filter by `v1/traces`. You should see POST requests to the Dash0 OTLP endpoint after page load and on each navigation.

### Browser errors from extensions are dropped, by STACK not by message (with three exceptions)

A visitor's browser extension raises its uncaught errors and unhandled promise
rejections on the *page's* `window`, so `@dash0/sdk-web` records them as
`browser.error` events attributed to `service.name=web`. Measured over a week of
production RUM, **102 of 105** browser errors came from two visitors'
extensions — a `chrome-extension://…` script looping
`Cannot read properties of undefined (reading 'M_ID')` every ~2s, plus a
MetaMask `inpage.js` connect failure — against 3 genuine first-party errors.

The filter lives in **`packages/web/src/lib/extension-errors.ts`** (pure
classification) and is installed by `installExtensionErrorFilter()` in
`lib/dash0-rum.ts`, which subscribes to `error` and `unhandledrejection` in the
capture phase and calls `stopImmediatePropagation()` on an extension-only error.

Four things not to "simplify":

- **It must run BEFORE `init()`.** The SDK subscribes inside `init()`
  (`addEventListener('unhandledrejection', …)` plus an override of
  `window.onerror`); window listeners fire in registration order, so
  registering first is what lets `stopImmediatePropagation()` preempt it.
- **Running first is not enough for the `onerror` half.** `window.onerror` is an
  event-handler IDL attribute: its listener slot is created at the FIRST
  non-null assignment and never moves, so the SDK's later assignment inherits
  the slot of anything that set `onerror` before us and runs ahead of the
  filter. `withOnErrorRegisteredLast()` in `lib/dash0-rum.ts` detaches the
  incumbent handler, registers our listeners, then re-assigns it — which moves
  it behind us. Deleting that re-seating makes the uncaught-error half a
  silent no-op on any page that touches `window.onerror` first.
- **It cannot be `ignoreErrorMessages`.** sdk-web 0.23.0's only error filter
  matches its regexes against the error MESSAGE. The extension message above is
  the commonest shape of a real first-party `TypeError`, so a regex wide enough
  to catch it would also silence our own bugs.
- **By stack, it drops only when EVERY source-bearing frame is an extension URL.**
  When an extension breaks our code the stack interleaves their frames with
  ours, and that error is our bug — it stays. When the stack proves nothing (no
  stack, or no line naming a source) the event's `filename` is consulted
  instead, and the error is kept unless that names an extension script. Two of
  the three exceptions below are the only drops that do not come from the
  stack; the third removes the SDK wrappers that produced the errors instead.

`preventDefault()` is deliberately not called, so the browser still logs the
error to the console.

**Three exceptions to "by stack", each measured on 2026-11-08.** Every
`browser.error` behind that day's `Web - Fatal Error` firings came from a
browser or an extension, and these three shapes got past the stack test:

| Shape | Seen | Why the stack cannot tell | How it is dropped |
|-------|------|---------------------------|-------------------|
| `Script error.` with `error: null`, `filename: ""` | 98 events, 83 sessions, Safari on iOS only | A script from another origin has its errors muted by the browser: no stack, no URL | `isMutedCrossOriginError`. The app serves every script it runs from its own origin, so a muted error cannot be ours. A cross-origin `<script>` added later needs `crossorigin` plus CORS headers, or its errors are dropped here. Residual risk: iPhone Safari once muted the app's own service-worker-served chunks (#201, #202); Next sets no `crossorigin` on its scripts, so that fix rests on the CORS header alone |
| A message naming `ethereum`, `__gCrWeb` or `__firefox__` | 58 events, 45 sessions (Brave iOS's `window.ethereum.selectedAddress = undefined`); 1 `__gCrWeb` (Chrome iOS) | iOS browsers evaluate injected scripts as the page's own, so the only frame is `global code@<page URL>:1:16` | `namesBrowserInjectedGlobal`, checked before the stack. Safe only while our code never touches these globals, which `extension-errors.spec.ts` enforces by scanning `src/` |
| `Permission denied to access property "apply"` | 84 events, 2 Firefox sessions | Thrown inside the SDK's own timer wrapper (`@dash0/sdk-web/dist/dash0.js`), a first-party frame | Not filtered: `wrapTimers: false` and `wrapEventHandlers: false` in `init()` remove the wrappers. They only add detail to errors from cross-origin scripts, and the timer wrapper called `.apply()` on Firefox extensions' privileged callbacks, which Firefox refuses |

### Hydration errors an extension caused are dropped; the rest carry the DOM changes made before hydration

React's production hydration error (`Minified React error #418; …args[]=HTML`)
says a node did not match the server HTML, but not which node or why. In
November 2026 it fired for 13 of 88 desktop Firefox sessions on
`/blog/open-agent-memory-format` and for no other browser, on identical HTML
and an identical bundle. That pointed at something in the browser (a
translation feature or an extension) editing the DOM before hydration, and the
telemetry could not say what.

By 2026-11-08 the sample was larger and the split held: #418 hit 73 of 1,480
Firefox sessions on that post (about 8% of desktop Firefox, 0.4% on Android),
2 of 2,485 Chrome and 0 of 1,682 Safari sessions. Nothing in the telemetry
told affected Firefox sessions from unaffected ones on the same build.

`startPrehydrationDomChangeRecorder()` (`lib/dash0-rum.ts`, started from
`instrumentation-client.ts` right after `initDash0Rum()`) watches the document
with a `MutationObserver` for 10 s. When a hydration error is reported,
`installHydrationErrorDomContext()` reads what it saw:

- **Something other than React made an edit hydration cannot step over**
  (`conflictingChangeCount` > 0): the error is dropped with
  `stopImmediatePropagation()`, like an extension's own error. Steppable edits
  are left out of that count: a node added directly under `<body>`, any later
  edit inside it and its removal, which react-dom 19 skips (subtree and all)
  while hydrating because extensions put their widgets there; and attribute
  changes such as `html[lang]`, which react-dom 19 never throws on. Counting
  them would blame an extension for a mismatch of ours.
- **Anything else** (no edit, only steppable ones, or no watch running): the
  error is kept and carries two attributes:

| Attribute | Example | Meaning |
|-----------|---------|---------|
| `lorekit.prehydration.dom_change_count` | `14` | Changes recorded before the error. `0` means "watched, nothing changed". **Absent** means nothing was watching at that moment: the recorder was not started, the parser was still running, or the 10 s window had passed |
| `lorekit.prehydration.dom_changes` | `+font in main>article>p ×12; html[lang]=fr` | De-duplicated summary in first-seen order: `+`/`-` a node added/removed at that location, `~` a text node's content changed, `html[lang]=…` the page language rewritten. At most 8 entries and 512 characters. Absent when the count is `0` |

**They ride on the hydration error and nothing else.** A signal attribute
describes the signal it carries (see "These used to be signal attributes"
above), so holding the summary for the whole watch would label every web
vital and request of those seconds. Instead two listeners on the hydration
error's own `error` event bracket the SDK's handler.
`installHydrationErrorDomContext()` is registered in `initDash0Rum()` **before**
`init()` (like the extension filter) and sets both attributes.
`installHydrationErrorDomContextReset()` is registered **after** `init()` and
clears them. The SDK snapshots signal attributes synchronously in its
`window.onerror` handler, so the error event keeps them and nothing created
later sees them. A next-task timer also clears them, in case something stops
the event before the reset runs.

Things not to "simplify":

- **A change counts only if React does not own the node.** react-dom stamps a
  `__reactFiber$…` key on every node it hydrates or creates (including the
  `<html>`/`<body>` singletons). That one test keeps React's own updates, Next's
  route announcer and `next/script` tags out of the summary, and replaces a
  "hydration finished" signal the App Router does not give. Dehydrated Suspense
  boundaries can hydrate after the root has committed.
- **Observation starts after the parser.** Before `readyState` leaves
  `loading`, every element the parser appends is a mutation too.
- **Only structure is recorded.** Tag names, ids and a three-level location,
  plus the `<html>` `lang`/`dir` values. No text, no body attribute values, no
  class names.

What it cannot see: an edit made before observation starts, which is when
`instrumentation-client.ts` runs or the parser finishes, whichever is later. A
#418 event with `dom_change_count = 0` therefore means either no edit happened
or the edit happened earlier, not that the server and client renders diverged.
Read it beside the browser breakdown. Such errors are kept, so a #418 that
still reaches RUM is either ours or an edit made too early to see.

A mismatch of our own fails for every visitor, so dropping one visitor's #418
because their extension also edited the page does not hide it: it still
arrives from everyone else.

### Quick console check (browser)
```js
// Run in the browser console on the deployed app:
process.env.NEXT_PUBLIC_DASH0_OTLP_ENDPOINT
// Should return the Dash0 endpoint URL, not undefined
```

If `undefined`, the env var wasn't set when the build ran — add it and redeploy.

---

## Local development (no Dash0)

To see spans in your terminal without sending to Dash0, the Edge Function logs to console when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset. For the Next.js app, you can temporarily override:

```bash
OTEL_TRACES_EXPORTER=console OTEL_METRICS_EXPORTER=console pnpm nx serve web
```

Without an endpoint the Next.js server registers no log pipeline, so `logger.*`
writes only its JSON line to stdout/stderr. The edge's `span.log()` records are
dropped with the spans when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset.

## Custom span attributes — propagation & service.name (from CLAUDE.md)

Canonical detail for the **OTel attributes** summary in the root [`CLAUDE.md`](../CLAUDE.md).

### Trace-context propagation (W3C `traceparent`)

- **Who sends it.** The CLI attaches `traceparent` to every outgoing REST call (`restFetch`),
  which is now *every* call its remote store makes — memory ops, `listScopes()`, all four
  `org.*` ops and the `ping` health probe. `packages/cli/src/store/remote.mjs` no longer
  references `mcpCall` at all (guarded by `packages/cli/test/source-hygiene.test.mjs`), so
  there is no second, MCP-shaped propagation path to keep in sync. Values are sourced
  from `getActiveTraceparent()` in `packages/cli/src/telemetry/telemetry.mjs`. Context is generated for
  **every** `traceCommand` run, including when telemetry export is disabled — propagation is
  decoupled from export. The browser sends it via `@dash0/sdk-web`. The Next.js **server**
  side sends it via `@vercel/otel`'s fetch instrumentation, configured in
  `packages/web/src/instrumentation.ts` — this needs an explicit
  `fetch: { propagateContextUrls: [...] }`, because `@vercel/otel` propagates context ONLY to
  Vercel deployment URLs by default. Without it every server action / RSC call to Supabase
  produced an orphan PostgREST / Edge Function span.
- **The Supabase origin allow-list lives in exactly one place** —
  `packages/web/src/lib/otel-origins.ts` (`supabaseOriginPattern()`), consumed by all three
  web call sites (`instrumentation.ts` server, `lib/dash0-rum.ts` browser) so browser and
  server can never drift. It is dependency-free
  (no React, no `next/*`, no node builtins) because it is evaluated in both the Node runtime
  and the browser bundle, and reads `process.env['NEXT_PUBLIC_SUPABASE_PROJECT_REF']` as a
  literal member expression so Next.js can inline it at build time. The pattern is anchored
  (`^https://…`) so a nested URL such as `https://evil.com/https://<ref>.supabase.co/x` never
  matches and plain `http://` is excluded. When the project ref is **unset** it deliberately
  fails open to any `*.supabase.co` / `*.supabase.in` host (kept so local/preview setups
  without the var still propagate) and emits a one-time `console.warn` so the widening is
  visible rather than silent.
- **Who receives it.** Every edge function's `traceRequest` (`supabase/functions/_shared/telemetry/otel.ts`)
  parses the inbound header; an invalid one falls back to a new root trace instead of a corrupt
  span. Responses carry a `traceparent` back (exposed via `Access-Control-Expose-Headers`) so a
  client can correlate with the server span.
- **The parser** is `packages/mcp-core/src/telemetry/trace-context.ts` (`parseTraceparent` /
  `formatTraceparent` / `isValidTraceId` / `isValidSpanId`), import-free and mirrored verbatim
  to `supabase/functions/_shared/telemetry/trace-context.ts`; drift is parity-guarded by
  `edge-parity.spec.ts`. Strict W3C validation: lowercase hex only, no all-zero ids, version
  `ff` rejected, version `00` fixed at four fields, future versions may append fields.
- **Span kinds.** Root request spans are SERVER (2), `TracedQuery` DB spans are CLIENT (3),
  everything else INTERNAL (1) — required for service-to-service edges in an APM.
- **The sampled flag is recorded and propagated, never acted on.** Edge spans emit
  `flags: sampled ? 1 : 0` and children inherit the parent's flag, but export stays AlwaysOn —
  sampling is deferred to the Dash0 pipeline (see Key decisions). Never turn the flag into a
  drop condition. The CLI emits flags `01` when its span will be exported and `00` when it will
  not, still carrying the trace id either way so the server can correlate.

### `service.name` inventory

Every emitting component and where its `service.name` is configured. A collision here
collapses two components into one indistinguishable node in the service map — keep these
unique.

| `service.name` | Component | Set in |
|---|---|---|
| `api` | **All** Supabase Edge Functions (`memories`, `orgs`, `openapi`, `mcp`, `health`, `blog`) | Hard-coded in `supabase/functions/_shared/telemetry/otel.ts`. No configuration required. |
| `web` | Next.js (server + browser) | `packages/web/src/instrumentation.ts` (server), `packages/web/src/lib/dash0-rum.ts` (browser). Both pin the literal `web`; `otel-conventions.spec.ts` asserts the two agree, because server and browser are ONE service told apart by `telemetry.sdk.language`, not by name |
| `cli` | CLI | `packages/cli/src/telemetry/telemetry.mjs` |
| `sweep` | The row-scaling benchmark ([above](#the-row-scaling-sweep)) | `scripts/telemetry/sweep-telemetry.mjs` |
| `load` | The load generator | `scripts/telemetry/load-telemetry.mjs` |
| `eval` | The eval harness ([above](#eval-runs-servicenameeval)) | `scripts/telemetry/eval-telemetry.mjs` |
| `e2e` | The website Playwright suite ([above](#website-e2e-runs-servicenamee2e)) | `packages/web-e2e/src/support/otel-reporter.ts` |

- **The last four are synthetic by construction** and each gets its own name for
  the same reason: a benchmark, a load test, an eval and a browser test all emit traffic nobody
  asked for, and folding any of them into `api`/`cli`/`web` would corrupt the
  very production numbers they exist to measure against. All four hard-code
  `deployment.environment.name=test` and are keyed by `vcs.ref.head.revision`.
- **The edge functions are one service, not five.** They share a deployment, a database and a
  lifecycle; each function is an *operation* on `api`, not a separate service. Splitting them
  fragments the service map for no analytical gain.
- **Tell the functions apart with `faas.name`**, set on every root span by `traceRequest` and
  derived from the operation name (`lorekit.memories` → `memories`, `lorekit.webhook.github` →
  `webhook.github`). The span name carries the same information. A new function gets this for
  free and cannot forget to set it.
- **Do not reintroduce a per-function `SERVICE_NAME` secret.** Supabase secrets are
  project-wide, not per-function, so one value can never name five functions — the previous
  attempt left `mcp` and `health` silently sharing a fallback name. The `SERVICE_NAME` env var
  is still honoured as an escape hatch, but nothing needs to set it and `config.toml` sets none.
- `service.namespace` is **`lorekit`** everywhere — hard-coded in each component's resource,
  never env-dependent.
- A prior Node.js MCP server (`packages/mcp-server/`, reported as its own `mcp` service — a
  separate Fly.io deployment with its own lifecycle) was never deployed and has since been
  removed. The `mcp` name is free again; it is not currently in use.
- The Supabase origin pattern used for browser + server trace-context propagation lives in one
  place: `packages/web/src/lib/otel-origins.ts`.
