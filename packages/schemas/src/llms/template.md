# LoreKit

> Shared, persistent memory for AI coding agents. Lessons survive session ends, machine reboots, and CI runs — stored in Supabase Postgres and served over MCP. Agents read relevant lessons at task start and write new ones when they learn something worth keeping.

## Quickstart (hosted — fastest path)

1. Create a free account at https://lorekit.io/login?mode=signup (GitHub, email + password, or magic link; existing users sign in at https://lorekit.io/login)
2. Go to Lore Explorer → Connect your agent → Generate new token (choose Read + Write)
3. Copy the token (shown once)
4. Connect your agent:

```bash
npx @lorekit/cli install \
  --endpoint https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/mcp \
  --token    lk_rw_<your-token>
```

5. Verify: `npx @lorekit/cli doctor`. Its `endpoint` line WARNS when the MCP
   URL is shaped wrong for an MCP client — a `*.supabase.co` endpoint must end in
   `/functions/v1/mcp`, any other host in `/mcp`. A URL like `.../functions/v1`
   still passes the REST-based `connectivity`/`authentication` checks but 404s for
   an MCP client. The warning names the config source and the fix, e.g.
   `npx @lorekit/cli install --project --force --endpoint https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/mcp`
   (`--force` is required: a plain re-install of an installed scope rewrites nothing).

`install` asks whether to wire the Claude Code lifecycle hooks. They inject
context into the agent — none of them writes memory (the write is still the
model calling `memory.write`). Three modes, selectable non-interactively with
`--hooks <mode>`:

- `all` — `SessionStart` (inject lessons), `UserPromptSubmit` (inject the few
  that match what you just typed, if any), `PostToolUseFailure` and `Stop`
  (nudge to record one). Preselected on a fresh install.
- `read-only` — `SessionStart` only: lessons are injected ONCE, nothing ever
  nudges, and nothing runs per turn.
- `none` — skills + MCP only; memory stays model-invoked.

`UserPromptSubmit` fires on every prompt, so it is deliberately quiet: it skips
trivial prompts, stays silent when nothing matches, and never re-shows a memory
already injected this session. `hooks.userPrompt: "off"` disables just that
event while keeping the rest of `all`.

An interactive re-run preselects whatever is already wired, so it never
resurrects hooks you declined. `--yes` / a non-TTY run takes that same
preselected value without asking — `all` on a fresh install, otherwise whatever
is already wired, and a hand-wired set matching no preset keeps exactly that set
(no event is added or removed; a stale hook command is still refreshed) — so
pass `--hooks <mode>` when you need a specific wiring.
`--hooks none` removes hooks that are already there; the older `--no-hooks` flag
only skips wiring new ones. `npx @lorekit/cli doctor` reports which events are
wired and in which scope.

The `SessionStart` block is bounded by a character budget
(`hooks.sessionStart.maxChars`, default 3000 — roughly 25 index lines) and, from
the other direction, by a line count (`hooks.sessionStart.maxLessons`, default
100, range 3–200) — whichever binds first, which at the default budget is almost
always `maxChars`. `maxLessons` is therefore best read as the DEPTH of the read:
it sets the per-scope candidate fetch (100 memories per scope by default, capped
at the API's 100-per-page maximum), so the ranker picks its ~25 rendered lines
from up to 400 candidates rather than from the newest handful. Memories are
ranked by recurrence and recency, then de-duplicated, before the budget is spent. A header
reading `9 of 50 memories loaded` means the block was truncated — the trailing
`More lore: …` line names which scopes hold the rest, and `memory.search` /
`memory.read` reach them. To have a scope in every session wherever you work
(`project::preferences`, say), list it in `hooks.sessionStart.scopes`: its
memories lead the block ahead of the ranked rest. Naming several of them by `scope::key`? Pass them all
as `memory.read`'s `refs` array in one call instead of one `memory.read` per
lesson — see the tool reference below. Holding only a bare key, with no scope?
`memory.read { key }` resolves it across every scope you can see, preferring the
most specific type (`project` → `branch` → `repo` → `global`) and naming the
scope that answered in the response. An omitted scope means EVERYWHERE, never
`global`. `hooks.sessionStart` picks the shape:
`hybrid` (default, list + that map), `index` (list only) or `map`
(map + the three most salient).

Self-hosting your own backend (your own Supabase + Vercel)? Compare full
self-host vs BYOD at https://lorekit.io/docs/self-host, then follow the full
install guide: https://github.com/mthines/lorekit/blob/main/docs/install.md

## Local mode (offline, no account)

Run the MCP server against plain markdown files on disk — no endpoint, no token:

```jsonc
{
  "mcpServers": {
    "lorekit": { "command": "npx", "args": ["-y", "@lorekit/cli", "mcp"] }
  }
}
```

Set `LOREKIT_MODE=local` or add `{ "mode": "local" }` to `.lorekit.json` at the repo root.
Lessons are stored in `~/.lorekit/` (global tier) and `<repo>/.lorekit/` (repo tier, commit or gitignore).

### Outage fallback (remote mode)

`LOREKIT_CACHE=on` (or `"cache": true` in `~/.lorekit/config.json`) makes `lorekit mcp` in remote mode keep a
local copy of the notes in `~/.lorekit/cache/`. When the hosted store is unreachable (network error, timeout,
5xx), reads answer from the copy with `stale: true`, writes are queued (`queued: true`) and replayed with
`expected_version` once LoreKit answers again. The remote wins a conflict; the losing note is saved in
`~/.lorekit/cache/<account>/conflicts/` and reported as `cache.conflicts`. Off by default. A `personal: true` write is never queued: it fails instead.

### Clients that reject dots in tool names

Tool names such as `memory.read` are valid MCP, but some clients (Antigravity) drop them. Set `LOREKIT_TOOL_NAMES=underscore`
on `lorekit mcp` to offer `memory_read` instead; the dotted names still work. The hosted MCP endpoint is unchanged.

## MCP endpoint

```
https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/mcp
```

Auth: `Authorization: Bearer <token>` — token prefix encodes permissions (see Tokens below).

## REST API

Memories, organizations, members and invites are also plain HTTPS + JSON under
`https://pqokxlhvnosogizsjztg.supabase.co/functions/v1`, with the same Bearer token.

- **Reference as Markdown (read this one):** https://lorekit.io/api-docs.md — every route,
  parameter, body and response, with a `curl` example each. `https://lorekit.io/api-docs`
  returns the same file to a request sent with `Accept: text/markdown`.
- OpenAPI 3.1 JSON: https://lorekit.io/api-docs/spec
- Interactive console (browser): https://lorekit.io/api-docs

A REST write is REAL unless it carries `X-LoreKit-Dry-Run: true`, which validates and authorizes
the request without changing anything. The browser console pre-fills that header; curl and SDKs
do not.

`GET /memories` is a conditional GET. Every `200` carries a weak `ETag` and `Cache-Control: private,
no-cache`; send it back as `If-None-Match` and an unchanged list is answered `304 Not Modified` with
no body, which is what a client that polls the list should do. The tag ignores the per-memory read
counters (`read_count`, `last_read_at`, `opened_count`, `last_opened_at`, `cited_count`,
`last_cited_at`), so a `304` means the lessons are unchanged but those counters in your copy may lag.
A `304` saves the download only: it is still a read, counted like a `200`, and costs the same request.
`POST /memories/list` is never conditional.

## Tokens

```
lk_rw_<32 chars>   # read + write
lk_ro_<32 chars>   # read only
lk_wo_<32 chars>   # write only
```

Tokens never expire unless revoked. Stored as SHA-256 hashes — shown once on creation.
Maximum 20 tokens per account. Generate, scope, and revoke at lorekit.io.

### Scoping

Beyond the read/write tier, a token can be narrowed to an allowlist of scope
patterns and to a tenancy. Both default to unrestricted; an unscoped token
behaves exactly as it always has.

- **Scopes** — exact scopes, or an owner wildcard (`repo::owner/*`). Empty = any
  scope. Max 50 patterns.
- **Organisations** — `all` (default) | `personal` (no org memories) | `selected`.
  Personal memories are reachable under all three.

A request that NAMES a scope outside the allowlist is refused (`-32003` on MCP,
`403` on REST) rather than answered with an empty list. A request that names no
scope is narrowed instead. `memory.scopes` is narrowed too, so a scoped token
cannot enumerate scope names it may not read. An account-wide sweep, which
carries no scope at all (`memory.purge`, `memory.purge_expired`), is refused for a
token that has an allowlist. `memory.quota` is answered for every token: it
returns counts only, `org_count` and `total` cover just the orgs the tenancy
reaches (`0` under `personal`), and `personal` stays account-wide because the cap is.

A `global` grooming rule reaches every scope, so a token with a scope allowlist cannot run or
save one (`groom.*`, `policy.create|update|delete` and their REST twins), even when the list names
`global`. Use a token with no allowlist.

A `repo::owner/repo` grooming rule also reaches that repo's branch records, so the allowlist must
cover `branch::owner/repo::*` as well as the repo scope.

Archive, delete and restore by scope+key reach your own records and the records of orgs your role allows (hard delete needs admin or owner); a token's scope allowlist only narrows that, and a record you cannot see is reported `404`.

A revoked token is rejected with HTTP 401 (`{"error":"Authentication required","code":"unauthorized"}`)
on REST and `-32001` on MCP. `npx @lorekit/cli doctor` verifies this directly: its
`connectivity` check probes the public `/health` function (network path only) and its
`authentication` check makes one authenticated request — `PASS` when the token is accepted
(including a `lk_wo_*` token answered 403 on a read), `FAIL` on 401. Replace a revoked token
with `npx @lorekit/cli install --force`, which offers to keep, replace, or remove the stored one.

### Permission matrix

{{PERMISSION_MATRIX}}

## Scope format

`::` is the only valid separator. The MCP tools lowercase every segment on ingest; the REST write path (`POST /memories`) stores the scope verbatim, so `memories.scope` can hold mixed case and a filter matches it exactly.

| Type | Format | Example |
|------|--------|---------|
| Global | `global` | `global` |
| Project (monorepo) | `project::{name}` | `project::agent-skills` |
| Repository | `repo::{owner}/{repo}` | `repo::mthines/gw-tools` |
| Branch | `branch::{owner}/{repo}::{branch}` | `branch::mthines/gw-tools::feat/x` |

Validation: single `:` → 400; `repo::` without `/` → 400; `branch::` without two `::` → 400; unknown prefix → 400; a segment containing a further `::` → 400 (`::` is reserved as the separator).

The same grammar applies when a scope is used as a FILTER, not just when it is written. `GET /memories`, `GET /memories/activity`, `GET /memories/facets`, `GET /memories/read-activity`, `DELETE /memories?scope=…&key=…` and `POST /memories/restore` all answer **400** for an ungrammatical `?scope=`. The body-transport forms `POST /memories/list`, `POST /memories/activity` and `POST /memories/facets` answer **400** for the same value in their JSON body: each decodes into the same reader as its `GET` twin, so the two transports cannot disagree about which scopes are legal. They previously passed the raw value through, so a bad scope matched nothing and the route answered `200` with an empty page (or, on delete/restore, `404`) — the same input getting a 400 from one route and a cheerful empty result from the others. A scope filter is the question being asked, so a malformed one is rejected rather than answered with a different question's result.

On those routes a filter carrying leading or trailing whitespace is a **400** as well: the grammar check trims before it looks, but the predicate does not, so the padded form could only ever match nothing. `GET /memories/read-activity` is the exception — it normalises the filter before comparing, so it trims the padding and answers **200**.

On the five `/memories` routes the filter is validated but **not** normalised: the write path stores `scope` verbatim over REST, so a filter matches exactly the string that was written. Lowercasing a filter would make a mixed-case row unmatchable by `GET /memories` and undeletable by its natural key. `GET /memories/read-activity` is the deliberate exception — it filters `usage_events`, whose `scope` is lowercased when the event is recorded, so it lowercases the filter to match its own column. The grammar is shared by all six; the case rule follows whichever path wrote the value. The array-valued `scopes` of `POST /memories/search` and `GET /memories/relevant` are not covered by this yet.

### Scope resolution (read order)

Query narrow → broad and merge. More-specific scope wins when the same key exists at multiple levels:

```
branch::{owner}/{repo}::{branch}   # most specific
repo::{owner}/{repo}
project::{name}                    # monorepo
global                             # least specific
```

### Wildcard search

`memory.search` accepts `"scopes": ["repo::mthines/*"]` (owner-level wildcard). Wildcards only work in `memory.search`.

## MCP tools

{{MCP_TOOLS}}

## Organizations & shared lore

- Every memory is personal by default. Add `org` to `memory.write` to write org-owned lore.
- All org members with read access see org-owned lore in their reads.
- Roles: `viewer` (read only), `member` (read + write/archive/restore), `admin` (+ hard-delete + invite management), `owner` (+ rename/delete org).
- Email invites match the signed-in account's email. Handle invites require a linked GitHub account with the matching handle.
- Scope→org binding: an admin can bind a scope to the org — subsequent writes under that scope auto-route to the org for write-capable members. Non-members fall back to personal (never rejected) with a `notice` — except from a token limited to selected orgs (`orgs_only`), which may not write personal memories: that write is refused, so pass `org`.
- Keeping records out of a bound org: pass `personal: true` on `memory.write` (CLI `--personal`), or ask an admin to add a personal key prefix (e.g. `user::`) to the binding. Without `org`, writes, edits, archive, delete and restore on a key with such a prefix act on your personal record only; pass `org` to reach the org's record. A key written with `personal: true` stays personal for that user on later calls that omit it, also after the record is archived, expired or purged; a force delete by scope and key forgets it, unless an org of yours holds the same key. The same applies to a key a prefix kept personal, also after the prefix is removed. Every write answers with `org`, where the record landed (`null` = personal).
- Manage orgs and members at lorekit.io → Settings → Organization.

## Filtering lore (dashboard Explorer + REST)

The Explorer at lorekit.io/lore filters on nine dimensions. Values combine with **OR inside one
dimension** and **AND across dimensions**, and the whole filter set is in the URL, so a filtered
view is a shareable link.

| Dimension | Memory field | Operators |
|-----------|--------------|-----------|
| Tag | `tags` | includes all (default), includes any, includes none |
| Kind | `kind` | is / is either of, is not |
| Host | `host` | is / is either of, is not |
| Agent | `source_agent` | is / is either of, is not |
| Trigger | `trigger` | is / is either of, is not |
| Repository | `origin_repo` | is / is either of, is not |
| Branch | `origin_branch` | is / is either of, is not |
| Pull request | `origin_pr` | is / is either of, is not |
| Owner | `personal` or an org slug | is / is either of, is not |

The same filters are on the REST list route, so an agent or the CLI can ask the same questions:

```bash
# Everything the `aw` agent learned on a branch, excluding one label
curl -H "Authorization: Bearer lk_ro_…" \
  "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/memories?\
source_agent=aw&origin_branch=main&tags=flaky&tags_mode=none"
```

Each dimension takes a comma-separated value list plus an optional `<dimension>_mode` of `in`
(default) or `nin` (negate); labels use `tags_mode` of `any` (default), `all`, or `none`.
`exclude_tags` (comma-separated) is a separate "carries none of these labels" condition ANDed with
`tags` in any mode, so `tags=perf&tags_mode=all&exclude_tags=flaky` is "tagged perf, not tagged
flaky". `GET /memories/facets`, `/activity` and `/pivot` (and their `POST` body forms) take it too.
In the Explorer, tags can carry an include pill and an exclude pill at once, and a memory's detail
panel offers filter in / filter out on every metadata value.

`kind` and `host` are the memory TAXONOMY: `kind` is the bucket type — a closed vocabulary of
`lesson`, `bus` and `signal` — and `host` is the skill or agent that owns the bucket. Together they
read as the phrase they exist for: `?kind=lesson&host=reviewer` is "reviewer's lessons". Note that
`host` is not `source_agent`: the host OWNS the bucket, the agent WROTE the row, and they can
differ.

### Finding lore nothing is using

Five numeric thresholds narrow the list by AGE and ACTIVITY rather than by a value — the same
conditions a retention policy is written in:

| Parameter | Range | Keeps a memory when |
|-----------|-------|---------------------|
| `min_age_days` | 1–3650 | it was created at least N days ago |
| `unseen_days` | 1–3650 | no agent has deliberately opened it for N days (one never opened ages from its creation date) |
| `max_seen_count` | 0–100000 | it has been written at most N times |
| `max_read_count` | 0–100000 | it has been DELIVERED at most N times (includes every bulk list/search ride-along) |
| `max_opened_count` | 0–100000 | an agent CHOSE to fetch it at most N times |

`max_opened_count=0` is the useful one: "nothing has ever deliberately fetched this." Prefer it
over `max_read_count=0`, which on a real store matches nothing — any memory that has been paged
over by a `memory.list` already carries a read count in the hundreds.

```bash
# Month-old lore nothing has ever chosen to open
curl -H "Authorization: Bearer lk_ro_…" \
  "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/memories?\
min_age_days=30&max_opened_count=0"
```

These work on the aggregate reads too — `/memories/facets`, `/memories/pivot` and
`/memories/activity` all take the same five, so a facet count describes the same set the list
returns rather than the un-narrowed population.

### Finding lore that IS used

Four more thresholds read the same rows the other way. They are READ-only — a retention policy
cannot carry them — and they reach the same four routes:

| Parameter | Range | Keeps a memory when |
|-----------|-------|---------------------|
| `opened_within_days` | 1–3650 | an agent deliberately opened it within N days (one NEVER opened does not match) |
| `min_seen_count` | 2–100000 | it has been written at least N times (every memory is written once) |
| `min_read_count` | 1–100000 | it has been DELIVERED at least N times |
| `min_opened_count` | 1–100000 | an agent CHOSE to fetch it at least N times |

`sort=opened_count` on `GET /memories` / `POST /memories/list` orders by that same counter, most
chosen first (ties by id); its `nextCursor` is only valid for that sort.

```bash
# The lore agents reach for most, top first
curl -H "Authorization: Bearer lk_ro_…" \
  "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/memories?\
min_opened_count=5&sort=opened_count"
```

`sort=last_opened_at` orders by the last DELIBERATE read instead — an agent's `memory.read` or
the CLI's `read`, never a bulk `memory.list`/`memory.search` page nor a human opening the
dashboard — most recent first (ties by id). Memories nothing has ever opened are not dropped:
they follow every opened one, so `total` is the same as for any other sort. Its `nextCursor` is
only valid for that sort. This is the Lore Explorer's **Recent read** order.

```bash
# What agents are reading right now, most recent first
curl -H "Authorization: Bearer lk_ro_…" \
  "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/memories?sort=last_opened_at"
```

### Finding lore that is about to expire

`?expiring_within_days=N` (1–365) narrows the list to memories whose TTL runs out soon — those
with an `expires_at` strictly after now and at or before now + N days. Memories with no TTL are
never included, and neither are ones that have already expired.

```bash
# What am I about to lose this week?
curl -H "Authorization: Bearer lk_ro_…" \
  "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/memories?expiring_within_days=7"
```

It is a relative horizon on purpose: "expiring in the next 7 days" still asks the same question
tomorrow, where a saved link with an absolute date would quietly become a view of the past. Use it
to review what is about to lapse and either let it go or refresh the TTL with `memory.write`
(`ttl_days`, or `clear_ttl` to make it permanent).

`GET /memories/facets` returns every filterable value with its memory count
(`{ "facets": [{ "facet": "origin_branch", "value": "main", "count": 27 }] }`), partitioned by
`?archived=true|false` and narrowable with `?facets=tag,trigger`. Use it to discover what can be
filtered on instead of listing memories and tallying them client-side — the tally is silently
truncated past the row cap.

### When the filters do not fit a URL (`POST /memories/list`, `/facets`, `/activity`)

Each of those three reads has a POST twin taking the SAME filters in a JSON body:

```bash
curl -X POST -H "Authorization: Bearer lk_ro_…" -H "Content-Type: application/json" \
  -d '{"scope":"global","host":["reviewer","aw"],"host_mode":"in","limit":50}' \
  "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/memories/list"
```

Reach for these when a dimension carries more values than a query string can hold, or when a
value contains a comma. The query form joins a dimension's values into one comma-separated
parameter capped at 2048 characters, so how many values fit depends on how long they happen to
be, and a comma inside a value is read as a separator. In the body every dimension is a real
array (`"host": [...]`, with its `host_mode`) bounded by a COUNT — 1000 values of up to 512
characters each — and a comma is just a character. `archived` and `limit` take their real JSON
types (`true`, not `"true"`).

Both transports decode to one filter shape server-side and report under the same
`memory.list` / `memory.facets` / `memory.activity` usage name, so the choice is purely about
what fits. The GET forms are unchanged and remain the right call for anything link-shaped. The
body is optional — a bodiless `POST /memories/list` is the unfiltered first page, not an error.

## Which lore matters right now (`GET /memories/relevant`)

Listing and searching tell you what EXISTS. They do not tell you what is worth reading:
`GET /memories` orders by `updated_at`, `POST /memories/search` by full-text match, and neither
knows that a lesson learned twelve times matters more than one written once. On an active repo
that difference is the whole game — the newest writes are usually one task's iteration log.

`GET /memories/relevant` is the ranked shortlist. It scores each candidate on **recency**
(exponential decay, 14-day half-life), **salience** (`log1p(seen_count)`, normalised across the
candidates), **relevance** (graded lexical match on `q` — Postgres `ts_rank_cd`, so a lesson whose
terms sit close together outranks one that merely mentions them) and **outcome**
(applied/resolution history — `1` on an outcome bus, `0.75` carried to a PR, `0.5` cold-start prior
when unproven), and returns a compact index:

```bash
curl -H "Authorization: Bearer lk_ro_…" \
  "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/memories/relevant?\
q=migration+backfill&scopes=repo::acme/app,global&limit=5"
```

```json
{
  "entries": [
    { "scope": "repo::acme/app", "key": "migration-order",
      "hook": "Always add the column before the backfill runs.",
      "score": 0.69, "factors": { "recency": 0.61, "salience": 0.85, "relevance": 0.8, "outcome": 0.5 },
      "seen_count": 9, "updated_at": "2026-07-30T09:12:00.000Z" }
  ],
  "candidates": 47
}
```

| Param | Default | Meaning |
|-------|---------|---------|
| `q` | — | Free-text query. **Optional** — omit it and the ranking is recency + salience, i.e. "what matters generally". With `q` the candidate window is cut by lexical rank, so the best matches are the ones that survive it; without `q` it is cut by recency. |
| `scopes` | all visible | Comma-separated, **most-specific first**; the order breaks ties, so a project lesson wins over the global one it ties with. |
| `limit` | `10` | 1–50. |
| `min_score` | `0` | Drop weak hits when injecting automatically — an irrelevant lesson every turn is worse than none. It now gates across the whole range: relevance used to be binary, which floored every matched hit at `(1 + 0.5) / 4 = 0.375` and made any lower value a no-op. Graded relevance removed that floor, so a `min_score` tuned against the old behaviour is stricter than it was — re-tune it against the `score` values you actually see. |

Bodies are not returned — fetch the ones you want with `memory.read`. `candidates` is how many
matched before ranking, so you can tell a shortlist from the whole set.

Ranking here is **deterministic and embedding-free**: the same request over the same rows returns
the same order, every time. `relevance` is a lexical score — term overlap and proximity computed by
Postgres — never a semantic or vector similarity, and nothing on this path calls a model.

## Limits

| Limit | Default |
|-------|---------|
| Active memories per user | 5,000 |
| Requests per minute per user | 600 |
| Requests per minute per API token | 300 |
| Requests per day per API token | 10,000 |

Archiving a lesson frees cap headroom immediately. Service-role / CI tokens are exempt.

When the cap is hit, `memory.write` returns a tool error (see below) telling you
to archive or delete first — you can act on it and retry.
Rate-limited requests receive HTTP 429 with a `Retry-After` header. REST clients on allowed browser origins can read that header and should wait at least that many seconds before retrying.
The per-token limits are counted per API token, on REST and MCP alike, so one
polling script cannot spend another token's budget. A daily refusal clears at
00:00 UTC (its `Retry-After` says when); poll less often or cache instead of retrying.
The per-user limit counts every MCP request. Among REST calls, only storing a memory (`POST /memories`) and the purges count toward it; other REST calls don't.
The CLI does not retry a refused command; `lorekit migrate` retries a refusal that clears within a minute, and session hooks stay silent.

Telemetry is bounded too. `GET /memories/usage`, `/memories/usage/runs` and `/memories/read-activity` read
usage events: the last **7 days** as individual events, older history as hourly aggregates
(`usage_events_hourly`) kept **200 days**, so `period=all` means the last 200 days. Totals are the same
either way; for a window reaching past 7 days the UTC hour containing its old edge is counted whole on the
older side (at most one hour). `GET /memories/utility`'s `cost` sums a daily read rollup kept **35 days**,
so a `since` older than that returns only what remains. The audit log is not purged.

## How failures come back

Two shapes, decided by whether the tool ran.

**A tool that ran and failed** returns a SUCCESSFUL result carrying `isError`:

```json
{ "jsonrpc": "2.0", "id": 1,
  "result": { "content": [{ "type": "text", "text": "Memory cap reached (5000). Archive or delete some lore first." }],
              "isError": true } }
```

That is the MCP spec's shape, so the model can see the failure and self-correct
rather than having the client library swallow it. You get it for anything you can
fix: the memory cap, a malformed scope, an invalid `ttl_*` or `created_at`, an
unresolvable org slug, an insufficient org role, and a stale `expected_version`.

**A version conflict** is how a conditional write fails. Every memory carries a
`version` (1 on create, +1 each time its value, tags, `attributes`,
`content_type` or `supersedes` changes; a TTL change or an identical rewrite
leaves it alone). `memory.write` returns it, and `memory.read` / `.list` /
`.search` return it on every entry. Send it back as `expected_version` and the
write applies only if nobody changed the memory in between (`0` = it must not
exist yet). Otherwise nothing is written and the text starts with
`version_conflict:` and names the stored version — re-read, reconcile, and retry
with that number. Over REST the same refusal is a `409` with
`code: "version_conflict"` and `current_version` in the body.

**A corrected memory says so.** A read returns `superseded_by` — the ids of the
live memories you can see whose `supersedes` names this one — when there is at
least one. Superseded memories still appear in lists and searches; they are
marked, not hidden.

**Writing a client? Check `result.isError`.** The HTTP status is `200` and there
is no `error` member, so a client that only tests for `response.error` reads
these as successes.

**A call that could not be dispatched** returns a JSON-RPC error:

| JSON-RPC code | Meaning |
|---------------|---------|
| `-32001` | Unauthorized — missing, invalid, expired, or rotated token |
| `-32003` | Forbidden — authenticated, but not permitted for this tool: a wrong-permission-tier token (read-only token on a write, write-only token on a read), an account-wide tool on a scoped key, or a scope outside the key's allowlist |
| `-32603` | Server fault — a DB outage or unexpected exception. Safe to retry. A BYOD storage misconfiguration (`LOREKIT_STORAGE_URL` set without `LOREKIT_STORAGE_SERVICE_KEY`) also returns `-32603`, with a message naming the missing variable — that one does not clear on retry; fix the function's secrets |
| `-32700` | Parse error — malformed JSON body |
| `-32601` | Unknown tool name |

Auth errors always arrive as HTTP `200` + a JSON-RPC error with the real request
id: a `401` makes streamable-HTTP clients retry a session handshake and hang.

## Architecture

- **MCP server** — Supabase Edge Function (Deno), endpoint `/functions/v1/mcp`
- **Web dashboard** — Next.js 15 on Vercel at `lorekit.io`
- **Database** — Supabase Postgres with row-level security and full-text search
- **CLI** — `@lorekit/cli` (Node, zero-dependency ESM, works offline)

## Guides

{{DOCS_INDEX}}

## Key documentation

- REST API reference (Markdown): https://lorekit.io/api-docs.md
- MCP tools reference: https://github.com/mthines/lorekit/blob/main/docs/mcp-tools.md
- Scope format: https://github.com/mthines/lorekit/blob/main/docs/scope-format.md
- API tokens: https://github.com/mthines/lorekit/blob/main/docs/api-tokens.md
- Limits: https://github.com/mthines/lorekit/blob/main/docs/limits.md
- Organizations & sharing: https://github.com/mthines/lorekit/blob/main/docs/org-sharing.md
- Deployment / self-hosting: https://lorekit.io/docs/self-host (full guide: https://github.com/mthines/lorekit/blob/main/docs/install.md)
- CLI reference: https://github.com/mthines/lorekit/blob/main/packages/cli/README.md
- Plugins (Claude / Cursor / Codex): https://github.com/mthines/lorekit/blob/main/plugins/README.md
