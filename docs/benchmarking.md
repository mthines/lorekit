# Benchmarking

Two experiments, and the difference between them decides which one answers your
question. Running the wrong one is the common mistake: they vary different
things and knee for different reasons.

| | **Row-scaling sweep** | **Load test** |
|---|---|---|
| Varies | **data shape** — rows per user | **traffic** — requests/sec |
| Answers | where per-user cost bends; whether a limit is set right | concurrency ceilings; which handler and statement is hot |
| Needs the edge deployed | No — it is all SQL-level | Yes |
| Repeatable against a shared environment | **No** — it permanently changes table size and index bloat | Yes — non-destructive |
| Against production | **Never** | Possible, behind the approval gate |
| Status | **Built** (`scripts/migrations/sweep-rows.mjs`) | **Built** (`scripts/load-test/load-test.mjs`) |

A load test measures requests/sec; a per-user cap governs rows. Neither number
tells you about the other, which is why the memory cap was settled with the
sweep and not with load.

---

## The row-scaling sweep

```bash
pnpm nx sweep supabase                                     # defaults
node scripts/migrations/sweep-rows.mjs --rungs 1000,5000,25000 --iterations 40
node scripts/migrations/sweep-rows.mjs --database-url postgresql://…   # bring your own DB
```

It boots a **throwaway** PostgreSQL 16 cluster, applies
`supabase/tests/bare-postgres-bootstrap.sql` plus every migration, runs
`supabase/tests/row-scaling-sweep.sql`, prints the tables, and exports the run
to Dash0.

Throwaway because this is a data-shape experiment: index bloat survives a
delete, and reclaiming it needs `REINDEX` or `VACUUM FULL`. So it must never run
against production — which shares the `memories` table with real tenants — and
preferably not against a shared preview project either.

### Prerequisites

```bash
pnpm install --frozen-lockfile          # a fresh container's install is incomplete
apt-get install -y postgresql-16-pgvector   # migrations 00060/00062 need `vector`
```

`initdb` must be present, not just `psql` — a client-only install passes the
`psql` check and then fails much later as a confusing "could not connect".
The runner probes for `initdb` for exactly that reason and names the fix.

### Flags

| Flag | Default | |
|---|---|---|
| `--rungs <list>` | `1000,5000,25000,100000` | focal-user row counts to measure at |
| `--users <n>` | `3` | background users |
| `--background-rows <n>` | `2000` | rows per background user (**fixed**, not swept) |
| `--iterations <n>` | `25` | timed repetitions per probe |
| `--database-url <url>` | — | skip cluster setup; the DB **will** be grown |
| `--keep` | off | leave the cluster running to query `sweep_timings` by hand |
| `--dry-run` | off | build both OTLP payloads into `$TMPDIR`, send nothing |

### What it isolates, and what it does not

The sweep moves **one** dimension: rows belonging to one focal user, which is
the dimension a per-user cap governs. Background users are seeded once at a
fixed size so the table and its indexes hold realistic content, but they do not
grow with the rungs. That keeps seeding linear and keeps a knee attributable as
a per-user effect.

**Total table size is a second dimension and the sweep does not vary it.** Raise
`--users` / `--background-rows` to move it. Per-user cost and whole-table cost
have different fixes — a partial index versus partitioning — so mixing them into
one number answers neither.

### Reading the output

Start with the **growth-factor** table, not the raw timings:

- **~1.0×** — flat. The probe is properly indexed.
- **tracking the row multiple** — a linear scan. This is the finding.
- **worse than the row multiple** — super-linear, usually a plan that switched
  to a sequential scan as the table grew.

Then read the two `EXPLAIN` blocks. A heap filter on `archived_at` instead of an
index-only scan is the shape to look for.

Local hardware is not Supabase hardware: the findings are the **shape** of the
curve and the **query plans**, never the absolute milliseconds.

### What it found

The memory cap is also a write-cost parameter, because `enforce_memory_cap()`
runs a `count(*)` over the user's active rows on every insert and no index covers
that predicate on the personal branch. The measurements, the org-branch control
that isolates the cause, and the one-line index that fixes it are in
**[limits.md → "The cap is also a WRITE-COST parameter"](./limits.md#the-cap-is-also-a-write-cost-parameter)**.
Not repeated here — one home per fact.

### Telemetry

Every run exports a trace plus four gauges under `service.name=sweep`, keyed by
`vcs.ref.head.revision`, so runs are comparable across commits instead of being
a number in a terminal. The signal list, the attribute contract and the
`db.plan.node_type` dimension are in
**[otel.md → "The row-scaling sweep"](./otel.md#the-row-scaling-sweep)**.

Verifying a run landed (traces are queryable; the gauge read-back path is an
open question below):

```bash
curl -sS -X POST \
  "https://api.europe-west4.gcp.dash0-dev.com/api/spans?dataset=default" \
  -H "Authorization: Bearer $DASH0_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"timeRange":{"from":"2026-08-22T00:00:00Z","to":"2026-08-22T23:59:59Z"},
       "filter":[{"key":"service.name","operator":"is","value":"sweep"}],
       "pageSize":50}'
```

Filter on `service.name = sweep`, **not** `deployment.environment.name = test` —
the daily smoke jobs carry that value too.

> **In a cloud sandbox, run the export with `NODE_USE_ENV_PROXY=1`.** Node's
> built-in `fetch` ignores `HTTPS_PROXY`, so without it the POST goes direct and
> returns `403 Host not in allowlist` **for a host that is allowlisted**. See the
> sandbox baseline in the root `CLAUDE.md`, point 6.

---

## The load test

```bash
# Dispatch it from the Actions UI (preferred — production runs need the gate):
#   Actions ▸ Load test ▸ Run workflow ▸ target / surface / auth / rps / … / ramp
#
# Or locally. The dashboard path (REST + JWT):
SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… SUPABASE_ANON_KEY=… \
  node scripts/load-test/load-test.mjs --target preview --rps 20 --duration 120 --users 5

# The AGENT path (MCP + lk_ token). Note the users: MCP gates every method at
# 5 rps/user, so 50 rps needs 10 — the script refuses fewer.
  … node scripts/load-test/load-test.mjs --target preview --surface mcp --rps 50 --users 10

# The CLI's remote path (REST + lk_ token — the api_key tier):
  … node scripts/load-test/load-test.mjs --target preview --surface rest --auth token

# Stress: step 20 -> 160 rps and report the highest sustained rate.
  … node scripts/load-test/load-test.mjs --target preview --surface mcp --ramp --rps 20 --max-rps 160 --users 80
```

| Flag | Default | |
|---|---|---|
| `--target <preview\|production>` | **none** | Required. `production` must be typed in full |
| `--rps <n>` | `20` | arrival rate |
| `--duration <s>` | `60` | drive duration |
| `--users <n\|auto>` | `5` | provisioned users, each with its own 300 rpm budget. `auto` derives the minimum the **peak** rate needs |
| `--seed <n>` | `50` | lore rows seeded per user, so reads return rows |
| `--surface <rest\|mcp>` | `rest` | `rest` = dashboard/CLI path, `mcp` = the **agent** path |
| `--auth <jwt\|token>` | per surface | `mcp`→`token`, `rest`→`jwt`. `rest`+`token` is the CLI's remote path |
| `--ramp` | off | stress mode: step the rate until saturation |
| `--max-rps <n>` | — | the ladder's ceiling; required with `--ramp` |
| `--dry-run` | off | build the OTLP payloads, send nothing |
| `--keep-users` | off | skip cleanup — debugging only; leaves real rows behind |

**There is deliberately no default target.** A load test writes real rows to a
real deployment, so "forgot the flag" fails rather than picking something, and
`prod` / `live` / `main` are all refused — `production` is spelled out or not
accepted.

Env: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, and
optionally `LOREKIT_TELEMETRY_TOKEN` to export. A missing telemetry token
degrades to "export skipped" and never fails the run.

#### Environment secrets the workflow needs

Both the `preview` and `production` GitHub Environments need all three. The
workflow pre-checks them and fails with a **named** list, because "which secret"
is the only useful question at that point.

| Secret | Status | Where it comes from |
|---|---|---|
| `SUPABASE_PROJECT_REF` | already there — `deploy.yml` and `preview.yml` use it | the project's ref |
| `SUPABASE_ANON_KEY` | already there — `deploy.yml` uses it | Supabase ▸ Project Settings ▸ API |
| `SUPABASE_SERVICE_ROLE_KEY` | **must be added** | Supabase ▸ Project Settings ▸ API ▸ `service_role`, for the same project as the ref |

`SUPABASE_URL` is **not** a secret — the workflow derives it as
`https://${SUPABASE_PROJECT_REF}.supabase.co`, the way every other workflow here
builds its URLs. Storing the project twice is two things to keep in sync, and
the first dispatch of this workflow failed for exactly that reason: it asked for
a `SUPABASE_URL` secret that had never existed in this repo.

The service-role key is the one credential that genuinely cannot be avoided or
weakened: provisioning and deleting users goes through the **Auth admin API**,
and the `lorekit_db_query_stats()` snapshot is service-role-only. A `lk_rw_*`
token cannot do either, so there is no lower-privilege version of this run.

#### Legacy `service_role` JWT or the new `sb_secret_…` key?

Supabase has two key generations, and both are offered in the dashboard during
migration. **Either works here** — the scripts send the key in *both* the
`apikey` header and `Authorization: Bearer`, which is the shape both generations
accept — so the key TYPE is not what a `401` is telling you.

| If legacy keys are… | Use |
|---|---|
| still enabled (the default) | either the legacy `service_role` JWT or `sb_secret_…` |
| **disabled** on the project | `sb_secret_…` only — a legacy JWT then returns `Invalid API key` |

Never `sb_publishable_…` or the `anon` JWT: those are the browser-safe keys and
cannot reach `/auth/v1/admin`.

#### Reading a `401 {"message":"Invalid API key"}`

Supabase returns that same body for **four** different mistakes, so the response
alone does not identify which. Three of them are not about the key's format at
all, which is what makes the built-in hint ("Double check your `anon` or
`service_role` API key") misleading — it points at the one thing that is usually
fine.

`checkServiceCredential()` in `scripts/load-test/load-test-lib.mjs` decides the two
decidable ones **offline**, before the first request, by decoding the JWT's
`role` and `ref` claims:

| Cause | How it is caught |
|---|---|
| key is for **another project** | `ref` claim vs the URL's subdomain — the likeliest cause after any change to how the URL is derived |
| **anon key in the service slot** (or the two swapped) | `role` claim |
| key **revoked / rotated** | not decidable offline — reported after the 401 |
| **legacy keys disabled** on the project | not decidable offline — reported after the 401 |

An opaque `sb_secret_…` key carries no claims, so it warns ("cannot be checked
offline") and always proceeds — a check that rejects a valid configuration is
worse than the 401 it replaces. Self-hosted URLs yield no project ref, so no
mismatch is ever asserted against them.

### What a run does

1. Provisions `--users` confirmed users through the Auth admin API and signs
   each in for a JWT.
2. Raises **`max_memories`** for them, and only that (see below).
3. Seeds `--seed` lore rows per user, so reads measure a populated table.
4. Snapshots `lorekit_db_query_stats()` through PostgREST with the service-role
   key — the same RPC the `profiling` function reads.
5. Drives the schedule, **open loop**.
6. Snapshots again, diffs, reports, exports, and deletes the users in a
   `finally` — deletion cascades to their memories and their `user_limits` row.

A project without `pg_stat_statements` (or without migration `00074` deployed)
still produces client-side percentiles; the attribution section simply says it
is unavailable. A degraded run, not a failed one.

### Reading the report

- **`429` is a separate column from `err`.** A throttled request is the
  guardrail working, and a run full of 429s exits **0**. Only 5xx and transport
  failures set a non-zero exit.
- **Percentiles cover successful requests only.** A 429 returns in microseconds
  and a timeout returns after 30 s; folding either into the distribution moves
  p95 for reasons unrelated to how fast the service is.
- **Watch the achieved rate.** Below 90 % of requested, the script warns — and
  that usually means *the runner* saturated, not the target.
- **The per-statement delta is the real output.** It turns "p95 was 240 ms" into
  "these three statements were 62 % of it".

#### Telemetry

**Every span and every datapoint carries `lorekit.load.surface` and
`lorekit.load.auth_tier`.** Both, on both signal types — a dimension present only
on the trace cannot filter a metric series, so without them on the datapoints an
MCP run and a REST run land in the SAME series and silently average together,
which is the one comparison this harness exists to make. Both are bounded
(`rest|mcp`, `jwt|token`), so they add no meaningful cardinality.

A **stress** run additionally emits one `lorekit.load.rung` child span per rung
(mirroring the sweep's rung spans — the waterfall is where a ladder becomes
readable) plus three series:

| Metric | Unit | Keyed by |
|---|---|---|
| `lorekit.load.rung.duration` | `s` | `rps`, `quantile` — the ladder as a curve |
| `lorekit.load.rung.achieved_rps` | `{request}/s` | `rps` — below requested means the *client* saturated |
| `lorekit.load.max_sustained_rps` | `{request}/s` | — the headline; **0** when the first rung already failed |

`rps` is a dimension here for the same reason the sweep's `rows` is: it is the
experiment's independent variable, the x-axis, bounded by the rung count.

The rung that ended the ladder carries `lorekit.load.rung.stop_reason`, which is
the one thing a bare number cannot convey.

Telemetry: one `lorekit.load` root span (not one per request — 20 rps for two
minutes is 2,400 spans of a synthetic client, and the per-request detail already
exists server-side) plus four gauges, under `service.name=load`. The run's
`lorekit.correlation_id` is the join key: the same value rides on every request
as `X-LoreKit-Correlation-Id`, so `?correlation_id=` scopes the usage read and
the server spans to that run.

### Constraints that shape the design

Recorded so they are not rediscovered the hard way.

### The rate limit decides the design

The limit is **already per-user**: `rate_limit_counters` is keyed
`(user_id, window_start)` and the ceiling comes from
`lorekit_get_limit(p_user_id, 'requests_per_minute')`. So **N seeded users give
N × 600 req/min** (N × 300 with one API token per user) with no code change.

Coverage is asymmetric, and this is what a load test has to work around:

| Surface | Rate limited? |
|---|---|
| MCP | **Yes** — every method (`supabase/functions/mcp/index.ts`) |
| REST writes | Only `POST /memories` (`create.ts`) and the two purge handlers |
| REST reads | **No** |

A naive load script against MCP measures the rate limiter, not the system.

### Which surfaces — `--surface` x `--auth`

Two dimensions, because the PAIR is what identifies a real caller. All three
pairings are genuinely different code paths:

| `--surface` | `--auth` | Who this is | Notes |
|---|---|---|---|
| `rest` | `jwt` | the **dashboard** (`packages/web/src/lib/api/`) | the default |
| `rest` | `token` | the **CLI** in remote mode | `lk_*` takes a different branch of `resolveRestAuth`, reached via a DB lookup on `api_tokens` |
| `mcp` | `token` | **agents** | its own handlers (`mcp/tools.ts`), its own auth span, and it rate-limits every method |

Defaults pick the real pairing per surface, so `--surface mcp` alone drives what
an agent actually does.

**They converge at the RPC/SQL layer and nowhere above it.** Both reach
`memory_write` and the same tables, so a DATABASE finding generalises. A
transport or auth finding does not — `lorekit.rest.auth` does not exist on the
MCP path at all, so the 193 ms it costs per request is invisible to agents.

An earlier version of this document claimed REST alone was sufficient because
"REST and MCP converge on the same handlers". The SQL and the RPCs, yes; the
**handlers, no** — MCP has its own. That sentence made the coverage gap look
smaller than it was, and the first Dash0 read of a real run is what exposed it.

**On MCP, the outcome is in the body, not the status.** JSON-RPC returns
application errors inside a **200**, so a driver that reads only the status code
scores every failed tool call as a success — a run can report 100 % ok having
accomplished nothing. `classifyMcpResponse` reads 429 first (the limiter answers
above JSON-RPC), then `error`, then a tool-level `isError`.

**The CLI process itself is still not measured.** `rest + token` covers what the
CLI *causes server-side*, which is the part that scales. Spawning the binary per
request would measure Node startup on the runner — a real question, but a
single-shot benchmark and a different instrument.

### Stress mode (`--ramp`)

`--ramp --max-rps N` steps the rate geometrically (20 → 40 → 80 → N) with the
same users and the same seeded rows, so a difference between rungs is the offered
rate and nothing else. It stops at the first rung that trips any of:

- **errors** above 1 % — the service is failing, not merely slow;
- **p99** above 5 s — latency has left the range anyone would ship;
- **429s** above 1 % — further rungs would measure the limiter, not the service;
- **achieved rate** below 90 % of requested — the *client* saturated, so a higher
  requested rate cannot actually be offered and every later rung is the same load.

The report ends with the highest sustained rate. Without `--ramp` a single rung
runs, which is the plain load test.

#### The rate-limit guard, and why it refuses rather than warns

MCP checks the limit on **every** method; REST checks it in only `create.ts` and
`purge.ts`, so on REST only the write share of the mix is gated and reads are
ungated. At the 300/min per-token default that is **5 rps per user** — so on MCP
50 rps across 5 users is **2x over**, and half such a run would 429.

`checkRateHeadroom` therefore **fails the run** and names the users required:

```
✗ mcp rate-limits every method, so 50 rps needs at least 10 users at
  300 req/min/user (50.0 limited rps ÷ 5.00 per user) — got 5.
  Raise --users to 10 (or pass --users auto), or lower --rps to 25.
```

A load test that silently measures its own throttling is worse than no load
test, because the number looks usable. With `--ramp` the check uses the
**ceiling**, not the starting rate — and says so, naming `--max-rps` rather than
`--rps`, because lowering the starting rate would not help: the ladder climbs to
the ceiling and fails at the same rung.

**`--users auto` is the other way out**, and it is why the workflow now defaults
to it. `users: 5` with `max_rps: 160` on `--surface mcp` was refused by
construction, so the obvious stress dispatch — pick mcp, tick ramp, leave the
rest alone — always failed ([run 32643090759](https://github.com/mthines/lorekit/actions/runs/32643090759)).
A default combination that cannot run is a bad default, not operator error.

`auto` is opt-in rather than the silent behaviour because **the cost is real and
invisible**: user count drives the SEED phase, which already dominated wall clock
at 5 users. On MCP, 160 rps means 32 users, and seeding 32 users takes
minutes before a single measurement. The script prints what it picked and warns
above 20. `maxRpsForUsers` is the inverse if you would rather pick the users and
derive the ceiling: on MCP it is simply `users x 5`.

### Scaling users, not limits

Raise **`max_memories`** for the seeded users — writes accumulate across runs and
you do not want run 5 failing on a cap, and a higher ceiling distorts nothing.

Do **not** raise `requests_per_minute` to concentrate load on one user. The
counter is `on conflict (user_id, window_start) do update set count = count + 1`,
so every concurrent request from one user contends on a **single row**. Raising
one user's limit and pushing hundreds of rps builds a hot row production never
sees — measuring lock serialization you invented. N users across N counter rows
is both realistic and free of the artifact.

Either limit is a one-row `user_limits` upsert (service-role; there is no
insert/update RLS on that table by design), and `user_limits.user_id` is
`references auth.users on delete cascade`, so deleting a test user cleans up its
override.

### The workflow

`.github/workflows/load-test.yml`. Dispatch-only plus a weekly **preview** run —
a scheduled trigger cannot reach production, because `inputs.target` is empty on
a cron fire and falls back to `preview`.

```yaml
on:
  workflow_dispatch:
    inputs:
      target:   { type: choice, options: [preview, production], default: preview }
      rps:      { default: '20' }
      duration: { default: '120' }
      users:    { default: '5' }
  schedule: [{ cron: '25 5 * * 1' }]   # preview only — never prod on a timer
```

- `environment: ${{ inputs.target || 'preview' }}` — production inherits the
  **existing approval gate** `deploy.yml` already uses. That is a real guard; a
  typed confirmation input is not.
- `concurrency: { group: load-${{ inputs.target }}, cancel-in-progress: false }`
  — matching `deploy.yml`'s posture, because a cancelled load test leaves rows.
- Cleanup happens twice: the script deletes its users in a `finally`, and
  `scripts/load-test/load-test-cleanup.mjs` runs `if: always()` as belt and braces for a
  job killed hard enough to skip that. The sweeper carries three independent
  guards — an **anchored** email pattern (not a prefix test), an age floor so it
  cannot delete a concurrently running test's users, and fail-closed handling of
  any user it cannot date.
- Stamp `X-LoreKit-Deployment-Environment: test` and a correlation id of
  `gh-run-<run_id>`, so the run filters apart in Dash0 and `?correlation_id=`
  scopes the usage read to it.
- **Every `run:` block sets `set -euo pipefail`, and the `pipefail` is
  load-bearing.** The drive step is `node scripts/load-test/load-test.mjs … | tee
  load-report.txt`, and GitHub's default shell is `bash -e` — which takes a
  pipeline's status from its **last** command. Without `pipefail` the step reads
  `tee`'s success, so a load test that died mid-run reported **green**. The one
  exception is the residue sweeper, which drops `-e` deliberately: a failed sweep
  must not fail a good load test, so it captures the exit code and emits it as a
  `::warning::` rather than swallowing it.

### Method

- **Open loop** — a fixed arrival rate, not N workers in a loop. Closed-loop
  hides latency under coordinated omission: when the server slows you send fewer
  requests and the numbers flatter you.
- **p50 / p95 / p99 plus 429 and 5xx counts.** Never means.
- **Warm up and discard.** The edge is serverless; cold starts dominate the
  first requests.
- **Snapshot `lorekit_db_query_stats` before and after and diff it.** The
  counters are cumulative, so a raw top-N is dominated by history. The diff is
  the sharpest output a run can produce: "62 % of p95 was SQL, and here are the
  three statements."

The unit tests run *before* provisioning, so a broken percentile or a
mis-built schedule fails in seconds rather than after users exist against a real
project. The report is uploaded as an artifact on every outcome.

**Caveat worth stating up front:** a shared 2-core runner saturates before the
target at any real concurrency, and network variance adds latency noise — so
distrust the client-side p95. It matters less than it sounds, because
`lorekit.self_time_ms`, `lorekit.io.wait_ms` and the `lorekit.db.query.*` metrics
are measured **server-side** and are robust to a noisy client. That is what makes
a cheap runner acceptable.

A production run writes real rows into the shared table and consumes real Dash0
ingest quota. Worth having, as a deliberate and approved occasional thing.

---

## Open questions

| Question | State |
|---|---|
| Apply the `(user_id) where archived_at is null` partial index? | Recommended by the sweep, deliberately not bundled with the profiling PR. Re-run the sweep afterwards and confirm `db.plan.node_type` flips to `Index Only Scan` before moving the cap. |
| Should REST reads be rate limited? | The PER-USER limit: MCP gates every method; REST gates only `create.ts` and the purge handlers, and whether that asymmetry is intended still needs a decision. Since 00133 a REST request made with an API token is also counted against the per-token limit (300/min, 10,000/day by default, [limits.md](./limits.md#per-token-limits)), which `checkRateHeadroom` does not model: a REST + token run above 5 requests/s per user passes the check and then measures 429s. |
| How are the sweep's gauges read back? | Ingest returns 2xx and the traces are queryable through `/api/spans`; the query path for metrics has not been found. Until it is, gauge exports are ingest-confirmed only. |
| Has `migrations.test.sql` ever run? | Its `PROF-*` assertions have not — `supabase start` needs Docker, which cloud sandboxes lack. CI's `Integration smoke` job is the first place they execute. |
