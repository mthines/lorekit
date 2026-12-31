# MCP Tools Reference

LoreKit exposes twelve `memory.*` tools, four `org.*` tools, and six retention
tools (`policy.*`, `groom.*`) via the MCP protocol — 22 tools total.

Every tool requires a valid API token or a dashboard session (see
[api-tokens.md](./api-tokens.md)), and every tool is gated by **token
permission**: read tools need `lk_rw_*` or `lk_ro_*`, write tools need `lk_rw_*`
or `lk_wo_*`.

`org.*` tools accept `lk_*` tokens as well as a dashboard JWT. They used to be
JWT-only, because their handlers called the org RPCs without naming an actor and
those RPCs derive one from `auth.uid()` — NULL on the service-role connection an
API token gets. They now pass the token owner explicitly as `p_actor_user_id`,
the same path the REST `/orgs` routes have used since
`supabase/migrations/00041_org_actor_override.sql`, which the RPCs honour **only**
on a verified service-role connection. So MCP and REST no longer disagree about
who may manage an org, and there is no reason to prefer one over the other for
authentication reasons.

**Token permission is not an org role.** `org.list` needs read permission and
the three mutations need write, but that only says what the KEY may attempt.
What the PERSON may do is still decided by `lorekit_org_can` inside the RPCs: a
`lk_rw_*` token held by a viewer passes the permission gate and is then denied
the rename, with `LK002`. The two gates are independent and both apply.

**Analytics reads are REST-only on purpose.** `GET /memories/usage`, `/tags`,
`/facets`, `/activity` and `/read-activity` have no MCP tool and no CLI command.
They power the dashboard's charts and drill-downs; they are not agent
primitives, and five extra entries in `tools/list` is context every session pays
for. See [decisions.md](./decisions.md). `/relevant` is the exception that is
already covered — `memory.list order=rank` answers the same question.

**Endpoint:** `https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/mcp`

### Tool annotations

Every `tools/list` entry carries the MCP `annotations` object (`readOnlyHint`,
`destructiveHint`, `idempotentHint`, `openWorldHint`), declared per tool in
`packages/schemas/src/shared/tool-catalog.ts`. All four hints are always sent:
a hint that is left out takes the spec default (`readOnlyHint: false`,
`destructiveHint: true`), which is how every tool — `memory.read` included —
used to show up as write + destructive in MCP clients.

| Class | Tools |
|-------|-------|
| Read-only | `memory.read`, `memory.list`, `memory.search`, `memory.scopes`, `memory.quota`, `memory.list_archived`, `org.list`, `policy.list`, `groom.preview` |
| Write, non-destructive | `memory.archive`, `memory.restore`, `memory.protect`, `groom.run`, `org.create`, `policy.create` |
| Write, destructive | `memory.write`, `memory.delete`, `memory.purge`, `memory.purge_expired`, `org.rename`, `org.delete`, `policy.update`, `policy.delete` |

The rules behind the split:

- **Read-only** is exactly the tools that need read token permission.
  `tool-catalog-parity.spec.ts` holds the two together. Reads still bump the
  read counters (`read_count`, `last_opened_at`), which records the call and
  leaves the lore unchanged.
- **Destructive** means the call can delete data or overwrite existing data in
  place. `memory.write` counts because an upsert onto an existing key replaces
  its value. A soft-archive (`memory.archive`, `groom.run`) is non-destructive
  because nothing is lost and `memory.restore` undoes it.
- **Idempotent** means repeating the same call has no further effect. The
  exceptions are `memory.write` (each normal write bumps `seen_count`; an `edit: true` write does not), `org.create`,
  and `policy.create`.
- **Closed-world** applies to every tool, because each one acts only on the
  LoreKit store.

---

## memory.write

Store or update a lesson. Requires a token with write permission (`lk_rw_*` or `lk_wo_*`).

```json
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "id": 1,
  "params": {
    "name": "memory.write",
    "arguments": {
      "scope": "repo::mthines/gw-tools",
      "key": "aw-lessons::worktree-naming",
      "value": "Always use the branch name as the worktree directory name to avoid stash conflicts.",
      "tags": ["skill::aw", "source::stuck-loop"],
      "source_agent": "aw-executor",
      "trigger": "stuck-loop"
    }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `scope` | ✓ | Canonical scope string — see [scope-format.md](./scope-format.md) |
| `key` | ✓ | Lesson identifier (max 512 chars) |
| `value` | ✓ | Lesson body in markdown (max 64 KB) |
| `tags` | | Array of tag strings, e.g. `["skill::aw", "source::manual"]` |
| `source_agent` | | Name of the agent writing this lesson |
| `trigger` | | What triggered the write (`stuck-loop`, `pr-webhook`, `manual`) |
| `kind` | | Bucket kind: `lesson`, `bus`, or `signal`. Omit to have it inferred from a `loop::<host>-lessons` tag. See **Taxonomy** below. |
| `host` | | Owning skill/agent (e.g. `reviewer`, `aw`). Omit to have it inferred from a `loop::<host>-lessons` tag. |
| `org` | | Org slug to write under (org-owned write). Omit for a personal memory. You must be a write-capable member (`member`/`admin`/`owner`, not `viewer`) of the org — verified server-side; supplying an org you're not authorized for is rejected. |
| `ttl_days` | | Integer 1–365. The memory auto-expires after this many days. Mutually exclusive with `ttl_minutes` and `ttl_seconds`; supply at most one. On an update, refreshes the expiry; omitting all three leaves the existing expiry unchanged (except on an `expected_version` write that revives an expired memory, which clears the past expiry). |
| `ttl_minutes` | | Integer 1–525600 (365 days in minutes). The memory auto-expires after this many minutes. Mutually exclusive with `ttl_days` and `ttl_seconds`. |
| `ttl_seconds` | | Integer 1–31536000 (365 days in seconds). The memory auto-expires after this many seconds. Useful for short-lived session memories (e.g. 30 s, 5 min). Mutually exclusive with `ttl_days` and `ttl_minutes`. |
| `origin_repo` | | Provenance: `owner/name` of the repository the lesson was recorded from. Lowercased. |
| `origin_branch` | | Provenance: the git branch the lesson was recorded from. Stored **verbatim** (case-sensitive) so the dashboard's `/tree/` link resolves. |
| `origin_commit` | | Provenance: the commit SHA (7–40 hex characters) checked out when the lesson was recorded. |
| `origin_pr` | | Provenance: the pull request number the lesson came out of. Rendered as a link to the PR when combined with `origin_repo`. |
| `attributes` | | Open metadata: an object of namespaced keys (lowercase, dot-separated, e.g. `ci.run_url`, `vcs.pr`) to string, number or boolean values. At most 32 keys; a key is at most 128 characters and a string value at most 1024. **Merged** on update; a key set to `null` is removed. |
| `content_type` | | `text/markdown` (default) or `application/json`. With `application/json` the value must parse. Omit on an update to keep the stored type. |
| `supersedes` | | The `id` of the memory this one replaces. Must name a memory this token can read **and** that has the same owner as the one being written: your own personal memory for a personal write, a memory in the same org for an org write. Anything else, including an id that does not exist, fails with the same error, so the field cannot be used to probe for ids. Kept on update unless re-supplied. |
| `cited` | | Lessons that shaped this run, as `scope::key` strings or memory ids. Unresolvable entries are dropped silently. |
| `expected_version` | | Integer ≥ 0. Write only if the memory at `scope`+`key` is still at this `version`; `0` means it must not exist yet. A mismatch writes nothing and fails with `version_conflict`, naming the stored version. Omit for an unconditional write. See **Versions** below. |
| `edit` | | Boolean. `edit: true` makes a maintenance edit of an existing memory: it counts no sighting (`seen_count` stays as stored), keeps the stored tags when `tags` is omitted, and fails with `memory_not_found` when no live memory has this `scope`+`key`. Omit for a normal write. See **Sightings and edits** below. |

**Provenance (`origin_*`).** `scope` says where a lesson **applies**; the four
`origin_*` fields say where it was **recorded from**, and the dashboard turns
them into links back to the pull request, branch, and commit. They matter most
for a `global` or `project::` lesson, whose scope names no repository at all.

Every field is independently optional and **the last KNOWN value wins**: on an
update, a field you omit keeps whatever a previous write recorded rather than
being erased, so a write from a machine with no git context is never
destructive. A malformed value is rejected (a 400 / tool error), never silently
dropped.

**They complement `scope`, they never contradict it.** Always send the full
origin, including `origin_repo`, even when the scope already names that repo —
storage stays complete so a lesson keeps its provenance if it is later re-scoped
or promoted from `branch::` to `repo::`. The *dashboard* is what de-duplicates:
the Metadata list shows one scope-derived **Repo** row (where the lesson
applies) and then only the origin rows that add something the scope cannot say.
A same-repo `origin_repo` is therefore not rendered twice, a `branch::` scope's
own branch is not repeated, and an origin in a *different* repo than the scope
is called out explicitly — that mismatch is a signal, not a bug.

The `lorekit` CLI fills these in automatically from git and the CI environment
(`LOREKIT_PR`, then `GITHUB_REF`'s `refs/pull/<n>/merge`, then
`GITHUB_PR_NUMBER`); pass `--no-origin` to opt out or `--origin-pr <n>` and
friends to override. Over the hosted MCP server the client has to supply them —
the server can only see what the call carries. The GitHub webhook receiver
records the PR, head branch, and head SHA of the delivery it ingested.

**Record extensions (`attributes` / `content_type` / `supersedes`).** Three
optional fields, added by migration 00119, for what the fixed columns cannot
say. A write that omits all three behaves exactly as before.

- `attributes` is where tool-specific metadata goes instead of being packed into
  tags: `{"ci.run_url": "https://…", "vcs.pr": 482}`. Values are scalars. On an
  update the map is merged into what is stored, so a write names only the keys
  it changes, and `null` deletes a key.
- `content_type: "application/json"` marks a value meant for a program (a CI
  result, a structured finding). The value must parse, on this write and on any
  later update that keeps the type.
- `supersedes` records that this memory replaces another, by the other's `id`
  (returned by `memory.write` and `memory.read`). The id survives a change of
  scope or key, which a `scope::key` reference does not. The server checks that
  you can read the target with this token and that it has the same owner as
  the memory being written (personal to personal, or the same org), and
  answers the same way for a
  target that is invisible to you and one that does not exist, so the field
  cannot be used to probe for other tenants' ids.

All three are validated by the shared parser in
`packages/mcp-core/src/provenance/record-extensions.ts` (mirrored into
`supabase/functions/_shared/provenance/`), so MCP and REST reject the same
inputs with the same message. `PATCH /memories/:id` does not accept them; set
them with a write.

**Versions (`version` / `expected_version` / `superseded_by`).** Every memory
carries a `version` (migration 00120): `1` when it is created, and one higher
each time its **content** changes — `value`, `content_type`, `attributes`,
`tags`, or a `supersedes` link being set or changed. Nothing else bumps it: not
a TTL change, a counter (`seen_count`, reads), an embedding, archive/restore, a
move between owners, a link cleared because its target was deleted, or a write
that changes nothing. A database trigger maintains it, so no caller can set it.
A write to an archived key starts a new record at version `1`.

`expected_version` turns a write into a compare-and-set. Read the memory, keep
its `version`, and pass it back on the write: if anyone changed the content in
between, the write is refused instead of silently overwriting their change.
`expected_version: 0` creates the memory only if it does not exist yet — an
archived or expired memory counts as absent, exactly as reads hide it (an expired
one is rewritten in place and keeps counting from its old version; with no
`ttl_days` / `ttl_minutes` / `ttl_seconds` / `clear_ttl` on that write its past expiry is cleared, so the
record is live again). The
check is atomic in the `memory_write` RPC. A refusal is an `isError` tool
result (REST: `409`) with code `version_conflict`:

```text
version_conflict: expected_version 3 does not match the stored version 4. Re-read the memory, then retry with its current version.
```

**Sightings and edits.** A normal write to an existing key counts a sighting:
it adds 1 to `seen_count`, the recurrence signal loops use to promote a lesson.
A groomer that trims, re-tags, or rewrites a lesson is not seeing it again, so
it passes `edit: true`:

```json
{ "scope": "repo::acme/api", "key": "db-migrations-need-explicit-tx", "value": "<the fixed body>", "edit": true }
```

The edit changes the value, tags, and fields like any update (attributes merge,
`version` bumps on a content change, `expected_version` still applies), leaves
`seen_count` and `created_at` unchanged, and keeps the stored `tags`,
`source_agent`, and `trigger` when they are omitted. It never creates a memory:
on a key with no live memory (absent, archived, or expired) it writes nothing and
returns an `isError` result (REST: `404 not_found`) whose text starts
`MemoryNotFoundError: memory_not_found: no live memory <scope>::<key> to edit.` Over REST the same flag is
`POST /memories` with `"edit": true`; `PATCH /memories/:id` already edits by id
without counting a sighting.

`superseded_by` is the reverse of `supersedes`: on `memory.read`,
`memory.list` and `memory.search`, a memory that other live records name in
their `supersedes` carries their ids, newest first. It is computed on read,
never stored, with one query per page; it only names records the caller can
read (same tenant filter as the read itself) that are neither archived nor
expired, and it is omitted when empty.

**Taxonomy (`kind` / `host`).** A self-improvement loop's bucket carries two
facts: WHAT KIND of memory it is and WHICH HOST owns it. `kind` is a closed
vocabulary — `lesson` (procedural, read every run), `bus` (a transient outcome
event, read only at promotion time), or `signal` (a durable per-repo filter,
read every run) — and `host` is the owning skill or agent. Both are first-class
columns, so a caller can filter (`GET /memories?kind=lesson&host=reviewer`) and
usage analytics can group by family and owner. You may set them explicitly; if
you omit them the server infers them from a `loop::<host>-lessons` tag
(`loop::review-outcomes` → `bus`/`review`, `loop::reviewer-comment-relevance` →
`signal`/`reviewer`), so a tagged write records them without extra arguments. On
an update the last KNOWN value wins, exactly like `origin_*`.

**Scope→org binding.** If you omit `org` but the scope is **bound to an org** (an admin set that up — see [org-sharing.md](./org-sharing.md#scope--org-binding-auto-routing)), the write auto-routes to that org **when you're a write-capable member**. A binding can also be a **wildcard prefix** (`repo::owner/*`), and when several bindings match, resolution is **most-specific-wins** (an exact scope beats any wildcard; a longer wildcard prefix beats a shorter one). If you're *not* a member of the winning org, it's saved to your personal lore instead (never rejected) and the response carries a `notice` explaining that — unless your token is limited to selected orgs (`orgs_only`), which may not write personal memories: that write is refused with an in-band `isError` result (`key_personal_denied`), so pass `org`. An explicit `org` always overrides binding resolution entirely.

**Returns:** `{ "id": "<uuid>", "created_at": "<iso>", "version": <n> }` — the `id` is the memory's stable identity, kept across updates; `version` is its version after this write — plus an optional `"expires_at": "<iso>"` when any `ttl_*` field was supplied, and an optional `"notice": "<string>"` when a write fell back to personal because the scope is bound to an org you can't write to.

**Default TTL — there isn't one, server-side.** Omitting every `ttl_*` field
means the memory never expires, and that is unchanged. Two things nonetheless
apply a default *before* the call reaches this endpoint, and neither is visible
here:

- The `lorekit` CLI resolves `ttl.default` / `scope.defaults.<prefix>.ttl_days`
  from the config layers and sends the result as `ttl_days` when `--ttl-days`
  and `--clear-ttl` were both absent. See
  [the CLI README](../packages/cli/README.md#default-ttl).
- The GitHub webhook receiver sets a TTL graded by the delivery's signal tier —
  90 days for a resolved review thread, 30 for a submitted review, 14 for a
  fresh comment (`packages/mcp-core/src/limits/ttl-defaults.ts`).

An agent calling this tool directly gets neither: it cannot read a config file
on someone's laptop, so if a lesson should decay it has to say so with
`ttl_days`.

---

## memory.read

Read a single lesson by key. `scope` is **optional** — omit it and the key is resolved across every
scope you can see (see [Unscoped reads](#unscoped-reads)).

```json
{
  "params": {
    "name": "memory.read",
    "arguments": {
      "scope": "repo::mthines/gw-tools",
      "key": "aw-lessons::worktree-naming"
    }
  }
}
```

**Returns:** `{ "id": "<uuid>", "value": "<markdown>", "updated_at": "<iso>", "scope": "<canonical scope>", "version": <n> }`, or
`null` if not found. `id` is the memory's stable identity (what `supersedes` and `cited` accept).
`attributes`, `content_type` and `supersedes` are included only when they hold a non-default value.
`superseded_by` (the ids of newer records that replace this one) is included only when non-empty —
see **Versions** under `memory.write`. `scope` names the scope that actually answered — the same value you passed when
you passed one, and the resolved winner when you did not. An ambiguous unscoped read additionally
carries `other_scopes: ["<scope>", …]`, every OTHER scope the key also exists in.

### Unscoped reads

Omitting `scope` is not an error and does not mean `global`. It means **"look everywhere I can
see"**: the key is matched across every visible scope and one winner is returned, chosen by scope
**type specificity** — `project` → `branch` → `repo` → `global`, the same `readOrder` the SessionStart
hook injects lessons in. Ties within a band break by most-recently-updated, then by scope ascending,
so the same call always resolves to the same lesson.

The precedence is over scope *types*, not over your own scope list, because there is no working
directory behind an MCP call — the server sees only a bearer token. A CLI read, which does know your
git context, still resolves the same way for the same reason: `lorekit show <key>` and
`memory.read { key }` must never hand you different lessons.

```json
{ "params": { "name": "memory.read", "arguments": { "key": "aw-lessons::worktree-naming" } } }
```

```json
{
  "value": "…",
  "updated_at": "2026-09-01T10:14:22.108Z",
  "scope": "repo::mthines/lorekit",
  "other_scopes": ["global"]
}
```

`other_scopes` is the signal to pass an explicit `scope` next time: the key was ambiguous, and only
you know which one you meant. It is omitted entirely when the key lived in exactly one scope.

Resolution considers at most the **50** most recent matching rows. That bound is far above the number
of scopes any one key realistically lives in; pass an explicit `scope` if you need a guarantee rather
than a resolution.

### The two argument shapes

`memory.read` takes **exactly one** of two shapes: `key` (with an optional `scope`), or `refs` alone.
A call carrying both is rejected (`refs cannot be combined with scope and key`), and so is one
carrying neither (`key is required`). A `scope` with no `key` is likewise rejected — a scope alone
describes a list, and `memory.list` is that tool.

The advertised `inputSchema` does **not** encode that as a top-level `oneOf`, even though JSON
Schema would: Amazon Bedrock refuses any tool whose `input_schema` carries `oneOf` / `anyOf` /
`allOf` at the top level, and it fails the **entire request** rather than dropping the one tool — so
one such schema costs a Bedrock-hosted client its whole `tools/list`, not one operation. The rule
therefore lives in the tool's `description` and is enforced by the server on every call. Nothing
about what the tool accepts changed; only the machine-readable form of the constraint did.

### Batch reads (`refs`)

Fetch several lessons in one call instead of one `memory.read` per lesson — fewer round trips, at
the cost of one call reaching into more than one scope. `refs` cannot be combined with `scope`/`key`.

```json
{
  "params": {
    "name": "memory.read",
    "arguments": {
      "refs": ["repo::mthines/gw-tools::aw-lessons::worktree-naming", "global::code-review-basics"]
    }
  }
}
```

Each entry is parsed by the same `scope::key` reference grammar `memory.write`'s `cited` field
uses: walk the `::` boundaries left to right and split at the first one whose left side is a
complete, valid scope — so a namespaced key (`aw-lessons::worktree-naming`) rides along in the key
half rather than being mistaken for another scope segment. The matched scope is used **verbatim**,
never lowercased — deliberately diverging from the singular `scope`/`key` path's normalisation
(see [Key decisions](../CLAUDE.md#key-decisions-do-not-relitigate) for why). Silently truncated past
32 entries, the same cap `cited` enforces.

Name only the references you actually need for this run: each ref resolves independently, so an
unknown, archived, or expired one lands in `missing` rather than failing the whole call — there is
no way to tell "doesn't exist" from "you can't see it" from `missing` alone.

A **malformed** reference does not land there. It is dropped before the query, as is every
reference past the 32nd, so neither appears in `entries` or in `missing`: the list is a not-found
report, never a malformed-input or truncation one. To tell "absent" from "never looked up", compare
`entries` + `missing` against what you sent.

**Returns:** `{ "entries": [{ "scope", "key", "value", "updated_at", "version" }], "missing": ["scope::key", …] }` (each entry also carries `superseded_by` when non-empty)
— `missing` names every well-formed reference within the first 32 that matched no lesson, in no
particular order.

---

## memory.list

List all lessons for a scope — newest first by default, or best-first with `order: "rank"`.
`scope` is **optional**: omit it to list across every scope you can see. Each entry names its own
`scope`, so a cross-scope page is still readable. Unlike `memory.read`, nothing is resolved away —
a list returns every match rather than one winner.

```json
{
  "params": {
    "name": "memory.list",
    "arguments": {
      "scope": "global",
      "tags": ["skill::aw"],
      "limit": 20,
      "order": "rank"
    }
  }
}
```

| Argument | Default | Description |
|----------|---------|-------------|
| `scope` | all visible scopes | Scope to list. Omit to list across every scope you can see |
| `tags` | `[]` | Filter — only return lessons with at least one of these tags |
| `key_prefix` | | Filter — only return lessons whose `key` starts with this prefix, e.g. `user::influences::sleep-token/drums`, to read a group of related lessons even when one is missing a shared tag. Same matching as `GET /memories`: case-insensitive, surrounding spaces trimmed (a blank prefix filters nothing), every character literal. 1–512 characters |
| `limit` | `50` | Max results (cap: 100) |
| `cursor` | | Opaque cursor from a previous response's `nextCursor`. Omit to start from the first page. Ignored when `order` is `rank` |
| `order` | `recency` | `recency` — `updated_at` desc with cursor pagination. `rank` — scores recency, salience, and outcome over a bounded candidate window, returned as a single top-N page. (The scorer's fourth factor, relevance, needs a query string; `memory.list` supplies none, so relevance is a constant 0 here and only contributes on the search/`q` path.) |
| `kind` | | Filter to one bucket family — `lesson`, `bus`, or `signal`. Rows written before migration 00056 have a `NULL` kind and are excluded when this is set |
| `host` | | Filter to the owning skill/agent, e.g. `reviewer`, `aw`, `ci-auto-fix` |
| `view` | `full` | `full` returns each entry's complete `value`. `summary` omits `value` and returns `value_bytes` + a 200-character `preview` instead |
| `group_by` | | `sig` returns signature groups instead of entries — see below |

**Returns:** `{ "entries": [{ "scope", "key", "value", "tags", "updated_at", "version" }], "hasMore": boolean, "nextCursor": string | null }` — each entry also carries `superseded_by` when non-empty; with `view: "summary"` each entry is `{ "scope", "key", "tags", "updated_at", "version", "value_bytes", "preview" }` instead, and `value` is omitted entirely. `scope` is present on every entry, scoped call or not, so one response shape covers both.

- `group_by: "sig"`: returns `{ "groups": [{ "scope", "sig", "records", "seen_count", "prs", "globs" }], "truncated": boolean }`
  instead of entries. Lessons whose key differs only in its `@<glob>` suffix fold into one group per scope
  and signature: `records` is how many globs carry it, `seen_count` the sum of their sightings, `prs` the
  distinct origin PRs, `globs` the sorted globs. Busiest first. It shows that one class of lesson keeps
  recurring across sibling packages, for example `consumer-impact:contract-break` under
  `packages/*/src/**`. Reads at most the 1000 most recently updated matching lessons (`truncated` says
  so); `limit`, `cursor`, `order` and `view` are ignored, and no per-lesson read is counted.
- `recency` (default): pass `nextCursor` back as `cursor` to read the next page.
- `rank`: a single bounded top-N page — `hasMore` is always `false` and `nextCursor` always `null`.
  Raise `limit` (cap 100) rather than paginating.
  Ranking scores at most the **200 most recently updated** rows in the scope (a bounded candidate
  window); in a scope with more than 200 active lessons the ranking is over that recency window,
  not the whole scope, and `hasMore: false` reflects the page — not that the scope is exhausted.

### Filtering by bucket

`kind` and `host` are the taxonomy columns added in migration 00056. Until they were accepted here,
kind/host filtering was reachable only over REST — an MCP client had to list a whole scope and
discard the wrong buckets itself. Both filters are applied **before** ranking, so `order: "rank"`
scores the bucket you asked for rather than whatever filled the 200-row candidate window first.

```json
{ "scope": "repo::mthines/lorekit", "kind": "lesson", "host": "reviewer", "limit": 20 }
```

**Pagination caveat on the `lorekit mcp` stdio server.** The hosted edge function narrows kind/host
in SQL, so cursor pagination behaves normally there. The local stdio server cannot: `GET /memories`
is its remote backend and the local file store has no kind/host columns, so it fetches the largest
page the route allows (100), filters client-side, and slices. A taxonomy-filtered list is therefore
a **single bounded page** on that surface — an inbound `cursor` is ignored and `nextCursor` is
always `null`, because no server-side keyset describes "the next filtered row". `hasMore` still
reports whether the page was cut; raise `limit` rather than paginating.

### Discovery reads: `view: "summary"`

A `full` list returns every body. At a ~1.9 KB median lesson that is ~95 KB of caller context for a
50-entry read, most of which an agent never consults — it is deciding *which* lessons apply, not
reading them all. `summary` answers that question directly:

```json
{ "scope": "repo::mthines/lorekit", "tags": ["loop::reviewer-lessons"], "view": "summary" }
```

```json
{
  "entries": [
    {
      "scope": "repo::mthines/lorekit",
      "key": "reviewer-lessons::prefer-explicit-null-checks",
      "tags": ["loop::reviewer-lessons"],
      "updated_at": "2026-08-14T09:12:04.221Z",
      "value_bytes": 1873,
      "preview": "## Prefer an explicit null check over a truthiness guard when the value can legitimately be 0…"
    }
  ],
  "hasMore": false,
  "nextCursor": null
}
```

`value` is **omitted**, not emptied — a summary entry is structurally distinguishable from a lesson
with an empty body. Follow up with `memory.read` for the handful of keys that matched.
`value_bytes` is the UTF-8 byte length, comparable with the 65,536-byte `value` cap.

---

## memory.delete

Soft-archive a lesson (default) or hard-delete it immediately. Requires a token with write permission (`lk_rw_*` or `lk_wo_*`).

```json
{
  "params": {
    "name": "memory.delete",
    "arguments": {
      "scope": "branch::mthines/gw-tools::feat/old-experiment",
      "key": "aw-lessons::stash-workaround",
      "force": false
    }
  }
}
```

| Argument | Default | Description |
|----------|---------|-------------|
| `scope` | required | Canonical scope string |
| `key` | required | Lesson identifier |
| `force` | `false` | When `true`, permanently hard-deletes the row (unrecoverable). When `false` (default), soft-archives the row — it is hidden from reads but can be listed via `memory.list_archived` and restored via `memory.restore`. |
| `org` | | Org slug to delete under (org-owned delete). Omit for a personal memory. Soft-archive requires a `member`/`admin`/`owner` role; hard-delete (`force: true`) requires `admin`/`owner` — a `viewer` or non-member is rejected on either. |

**Returns:** `{ "deleted": boolean, "archived": boolean }`

- Soft-archive (default): `{ "deleted": false, "archived": true }` if found, `{ "deleted": false, "archived": false }` if already archived or missing.
- Hard-delete (`force: true`): `{ "deleted": true, "archived": false }` if found, `{ "deleted": false, "archived": false }` if not found.

---

## memory.search

Full-text search across all lessons. Supports owner-level scope wildcards.

```json
{
  "params": {
    "name": "memory.search",
    "arguments": {
      "q": "worktree naming conflict",
      "scopes": ["repo::mthines/*", "global"],
      "tags": ["skill::aw"],
      "limit": 10
    }
  }
}
```

| Argument | Default | Description |
|----------|---------|-------------|
| `q` | required unless `paths` is given | Full-text query (Postgres `websearch` mode) |
| `paths` | | The changed repo paths (1 to 1000), e.g. the files of a PR. Keeps only lessons whose key ends in `@<glob>` where the glob covers one of the paths, **before** `limit` is applied. See below |
| `per_glob_limit` | `2` | With `paths`: the most lessons one glob may contribute (1 to 100) |
| `scopes` | all scopes | Scope filters. Supports `repo::owner/*` wildcard |
| `tags` | `[]` | AND-filter on tags |
| `limit` | `20` | Max results (cap: 100) |

**Returns:** `{ "entries": [{ "key", "value", "scope", "tags", "version", "rank" }] }` (each entry also carries `superseded_by` when non-empty)

### Path-scoped search (`paths`)

A lesson about part of a codebase carries that part in its key: `<prefix>::<signature>@<glob>`, for
example `reviewer::consumer-impact:contract-break@packages/billing/**`. The glob is whatever follows
the **last** `@`. `lib/**` and `lib/*` name the directory `lib`; a glob covers a path when it is that
directory or sits under it, on whole segments (`lib/**` covers `lib/a/b.ts`, not `library/a.ts`).
`**` covers everything. No other wildcard is interpreted. A key with no `@<glob>` never matches
`paths`.

- **Filtered before the limit.** The database narrows to keys a changed path could match first, so a
  lesson that text relevance would rank sixth on a large PR is still returned. Without this, a client
  that filtered the top 5 by glob afterwards lost it.
- **Most specific first.** Order: the glob covering the most changed paths, then the deepest glob,
  then `seen_count`, then `updated_at`, then key. `per_glob_limit` caps how many lessons one glob
  contributes, so one busy package cannot take every slot of a cross-package change.
- **One bounded page.** `hasMore` is always `false` and `nextCursor` always `null`; `cursor` together
  with `paths` is refused. Ranking reads at most the 1000 most recently updated lessons whose key
  could match.
- `paths` can replace `q`; with both, `q` narrows by text as well. The offline store (`lorekit mcp`)
  and `POST /memories/search` answer the same way.

---

## memory.archive

Soft-archive a lesson. Archived entries are hidden from normal reads (`memory.read`, `memory.list`) but
can be listed via `memory.list_archived` and fully restored via `memory.restore`. Requires a token with write permission (`lk_rw_*` or `lk_wo_*`). Pass `org` to archive that org's record.

```json
{
  "params": {
    "name": "memory.archive",
    "arguments": {
      "scope": "global",
      "key": "aw-lessons::old-tip"
    }
  }
}
```

**Returns:** `{ "archived": true }` if the row was found and archived, `{ "archived": false }` if it was already archived or not found.

---

## memory.restore

Restore a soft-archived lesson back to active. Requires a token with write permission (`lk_rw_*` or `lk_wo_*`). Pass `org` to restore that org's record; if the key was archived more than once, the newest copy comes back.

```json
{
  "params": {
    "name": "memory.restore",
    "arguments": {
      "scope": "global",
      "key": "aw-lessons::old-tip"
    }
  }
}
```

**Returns:** `{ "restored": true }` if the row was found in the archive and cleared, `{ "restored": false }` if it was already active or not found.

---

## memory.scopes

List every scope the caller can see, with how many active memories it holds and when it was
last written to. Takes no arguments. Requires a token with read permission (`lk_rw_*` or
`lk_ro_*`).

No other read tool *requires* a scope — `memory.read` / `memory.list` resolve across everything
visible when you omit theirs, and `memory.search` takes an optional `scopes` list — but they all
answer a question about lore, not about the shape of your store. This one answers the shape: which
scopes exist, how much each holds, and when each was last written. Reach for it when you want to
*name* a scope (to narrow a list, or to decide where a write belongs), not merely to read without
one.

It is **store-wide**, not limited to any working directory — unlike the `lorekit list` /
`search` / `stats` commands, which are scoped to the current repo. It is the same inventory
`GET /memories/scopes` and the `lorekit scopes` command return.

```json
{
  "params": {
    "name": "memory.scopes",
    "arguments": {}
  }
}
```

**Returns:** `{ "scopes": [{ "scope", "count", "last_activity" }] }`, sorted by count desc then scope asc (busiest scope first).

```json
{
  "scopes": [
    { "scope": "global", "count": 12, "last_activity": "2026-07-30T09:12:00.000Z" },
    { "scope": "repo::acme/app", "count": 3, "last_activity": "2026-07-28T17:04:00.000Z" }
  ]
}
```

- `count` is **active** memories only — non-archived and non-expired.
- `last_activity` is the newest `created_at` among exactly those counted rows, or `null`.
  It lets you judge which scopes are live without listing their rows to find out.

The aggregation runs in Postgres (`lorekit_memory_scopes`, migration 00039), not by listing
rows and deduping client-side — a client-side count is silently truncated past the row cap,
so whole scopes go missing for exactly the accounts with the most lore.

> The local stdio server (`lorekit mcp`) exposes this tool too, over whichever store is
> configured, and honours the same scope-ascending ordering — the offline store enumerates in
> walk order, so the server sorts before answering. When a store cannot enumerate — an
> unreachable or unconfigured remote — it answers `{ "scopes": [], "note": "<reason>" }`
> rather than failing the call, matching how the `lorekit scopes` command degrades.

---

## memory.quota

How many active memories you hold against your plan's cap, and how many writes are left before
`memory.write` is refused with `memory_cap`. Takes no arguments. Requires a token with read
permission (`lk_rw_*` or `lk_ro_*`); a service-role token has no user and is refused.

`personal` is the pair the cap enforces: your personal memories against your personal limit, with
`remaining` = limit − count (never negative). Org-owned memories count against each org's own cap,
so they are reported as `org_count` beside it and never subtracted. It is the same answer
`GET /memories/quota` and the `lorekit quota` command return.

A token narrowed to `personal` or to selected orgs sees `org_count` and `total` over only the
orgs it reaches: `0` under `personal`. `personal` is never narrowed, by tenancy or by a scope
allowlist, because the cap it is measured against is account-wide
([what a scoped token sees](./api-tokens.md#what-a-scoped-token-sees)).

```json
{
  "params": {
    "name": "memory.quota",
    "arguments": {}
  }
}
```

```json
{
  "plan": "free",
  "personal": { "count": 3318, "limit": 5000, "remaining": 1682 },
  "org_count": 982,
  "total": 4300
}
```

---

## memory.list_archived

List soft-archived lessons for a scope, newest archived first. Requires a token with read permission (`lk_rw_*` or `lk_ro_*`). `scope` is **optional** — omit it to list the archive across every scope you can see.

```json
{
  "params": {
    "name": "memory.list_archived",
    "arguments": {
      "scope": "global",
      "tags": ["loop::aw-lessons"],
      "limit": 20
    }
  }
}
```

| Argument | Default | Description |
|----------|---------|-------------|
| `scope` | all visible scopes | Scope to list archived entries for. Omit to list across every scope you can see |
| `tags` | | Only entries carrying ANY of these tags (OR) — the same semantics as `memory.list` |
| `limit` | `50` | Max results (cap: 100) |

**Returns:** `{ "entries": [{ "scope", "key", "value", "tags", "updated_at", "archived_at" }] }`

---

## memory.purge

Permanently delete archived lessons whose `archived_at` timestamp is older than `retention_days`.
This operation is unrecoverable. Requires a token with write permission (`lk_rw_*` or `lk_wo_*`).

> **Note:** Service-role callers (CI) cannot call this tool — the purge is always scoped to a specific user.
> Use the Supabase RPC `purge_archived_memories` directly for admin purges.

```json
{
  "params": {
    "name": "memory.purge",
    "arguments": {
      "retention_days": 30
    }
  }
}
```

| Argument | Default | Description |
|----------|---------|-------------|
| `retention_days` | `30` | Minimum age (in days) since archiving before a row becomes eligible. Min: 1, Max: 365. |

**Returns:** `{ "purged": number }` — count of permanently deleted rows.

---

## memory.purge_expired

Permanently hard-delete all TTL-expired memories for the current user. Expired rows
are those with an `expires_at` in the past that have not yet been physically removed.
Requires a token with write permission (`lk_rw_*` or `lk_wo_*`).

This tool complements `memory.purge` (which removes archived rows) and is safe to
call periodically — it only removes rows the caller wrote and whose TTL has elapsed.

```json
{
  params: {
    name: memory.purge_expired,
    arguments: {}
  }
}
```

No arguments required.

**Returns:** `{ purged: <count> }` — number of expired rows permanently deleted.

---

## memory.protect

Mark or unmark a lesson as protected — excluded from every grooming candidate set regardless of policy. Requires a token with write permission (`lk_rw_*` or `lk_wo_*`).

```json
{
  "params": {
    "name": "memory.protect",
    "arguments": {
      "scope": "repo::mthines/lorekit",
      "key": "aw-lessons::worktree-naming",
      "protected": true
    }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `scope` | ✓ | Canonical scope string |
| `key` | ✓ | Lesson identifier |
| `protected` | ✓ | `true` to protect, `false` to unprotect |

**Returns:** `{ "protected": boolean }`

---

## Retention policies (`policy.*`, `groom.*`)

Six tools automate grooming: `policy.*` manages **saved** rules, `groom.*` **previews or runs** a sweep (either a saved policy or an inline condition set). All six require a token with the matching permission (read for `policy.list`/`groom.preview`, write for the rest) and are server-side only — the local two-tier store has no equivalent (`retention_policies` is a Postgres table), matching `memory.purge`/`purge_expired`.

**All six also obey the key-scope allowlist (00068), the same as `memory.*`.** `policy.create` refuses a target `scope` outside the allowlist; `policy.update`/`policy.delete` refuse on the policy's STORED scope (fetched before the mutation — a policy's scope is not itself an updatable field); `policy.list` NARROWS rather than refuses, dropping a fenced-scope policy from the result; `groom.preview`/`groom.run` refuse on the resolved scope, whether it came from an inline `scope` or from the `policy_id` they resolved. See [api-tokens.md](./api-tokens.md#what-a-scoped-token-sees) for the full table.

A policy or an inline groom call can carry the same **eight dimension filters** the Lore Explorer's filter bar offers, each paired with a `*_mode` that controls how it combines — every condition (age/count AND every named dimension) is **AND-ed together**; a policy with no conditions at all matches every non-protected lesson in scope:

| Filter | `*_mode` values (default) | Matches lessons whose… |
|--------|---------------------------|------------------------|
| `tags` | `any` \| `all` \| `none` (`any`) | tags satisfy the mode against the given list |
| `kind` | `in` \| `nin` (`in`) | `kind` is one of (or, with `nin`, none of) the given values |
| `host` | `in` \| `nin` (`in`) | `host` is one of / none of the given values |
| `trigger` | `in` \| `nin` (`in`) | write `trigger` is one of / none of the given values |
| `source_agent` | `in` \| `nin` (`in`) | `source_agent` is one of / none of the given values |
| `origin_repo` | `in` \| `nin` (`in`) | `origin_repo` is one of / none of the given values |
| `origin_branch` | `in` \| `nin` (`in`) | `origin_branch` is one of / none of the given values |
| `origin_pr` | `in` \| `nin` (`in`) | `origin_pr` (as digit strings, e.g. `"482"`) is one of / none of the given values |

On `policy.update`, every field (the age/count conditions and all eight dimensions) is **optional and independently clearable**: omit a field to leave it unchanged, or pass an explicit `null` to clear a previously-set condition.

### policy.list

List every retention policy you own. No arguments.

**Returns:** `{ "entries": [{ "id", "scope", "name", "mode", "enabled", "min_age_days", "unseen_days", "max_seen_count", "max_read_count", "max_opened_count", ...dimension filters, "created_at", "updated_at" }] }`

### policy.create

Create a scoped retention policy that auto-archives (never hard-deletes) matching lessons.

```json
{
  "params": {
    "name": "policy.create",
    "arguments": {
      "scope": "repo::mthines/lorekit",
      "name": "stale ci bus events",
      "kind": ["bus"],
      "kind_mode": "in",
      "tags": ["ci::pr-review-state"],
      "tags_mode": "all",
      "min_age_days": 30
    }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `scope` | ✓ | Scope the policy matches |
| `name` | ✓ | Human-readable name |
| `mode` | | `review` (default) — surfaced for a human to run manually via `groom.preview`/`groom.run --policy-id`. `auto` — swept nightly, but only once also `enabled` |
| `enabled` | | Whether `auto` mode is active. Always starts `false`, even when `mode` is `auto` — a saved rule never archives anything unattended |
| `min_age_days`, `unseen_days`, `max_seen_count`, `max_read_count`, `max_opened_count` | | Age/count conditions — see `memory.list`'s equivalents above |
| the eight dimension filters + `*_mode` | | See the table above |

**Returns:** The created policy object.

### policy.update

Update a retention policy. Every field but `id` is optional; an explicit `null` clears that condition.

```json
{
  "params": {
    "name": "policy.update",
    "arguments": { "id": "…", "kind": null, "host": ["reviewer", "aw"] }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `id` | ✓ | The policy id to update |
| everything else | | Same fields as `policy.create`, all optional; omit to leave unchanged, pass `null` to clear |

**Returns:** The updated policy object.

### policy.delete

Delete a retention policy. Deletes the **rule only** — never touches the lessons it matched.

| Argument | Required | Description |
|----------|----------|-------------|
| `id` | ✓ | The policy id to delete |

**Returns:** `{ "deleted": boolean }`

### groom.preview

Preview the lessons a saved policy or an inline condition set would archive, without changing anything.

```json
{
  "params": {
    "name": "groom.preview",
    "arguments": { "scope": "repo::mthines/lorekit", "kind": ["bus"], "min_age_days": 30 }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `policy_id` | | Preview an existing saved policy. Mutually exclusive with `scope`/conditions |
| `scope` | | Inline scope to match. Mutually exclusive with `policy_id` |
| the age/count conditions + the eight dimension filters | | Same as `policy.create`, all optional |

Pass either `policy_id` or `scope` (with optional conditions), never both.

**Returns:** `{ "count": <number>, "keys": [{ "scope", "key" }] }` — the SAME candidates `groom.run` would archive.

### groom.run

Archive every lesson a saved policy or an inline condition set matches. Soft-archive only — never hard-deletes; recoverable via `memory.restore`. Same arguments as `groom.preview`.

**Returns:** `{ "archived": <number>, "keys": [{ "scope", "key" }] }`

---

## How failures come back

There are **two** shapes, and which one you get depends on whether the tool ran.

### A tool that ran and failed → a successful result with `isError: true`

```json
{ "jsonrpc": "2.0", "id": 1,
  "result": { "content": [{ "type": "text", "text": "Memory cap reached (5000). Archive or delete some lore first." }],
              "isError": true } }
```

This is the MCP spec's shape, and the reason is the point of it:

> Any errors that originate from the tool SHOULD be reported inside the result
> object, with `isError` set to true, *not* as an MCP protocol-level error
> response. **Otherwise, the LLM would not be able to see that an error occurred
> and self-correct.**

A protocol error is consumed by the client library and may never reach the
model — `mcp-remote` surfaces one as a transport failure. So an agent that hit
the memory cap used to be told nothing it could act on, when "cap reached,
archive something" is exactly the kind of thing an agent can fix by itself.

You get this shape for anything **the caller can fix**: the memory cap, a
malformed scope, an invalid `ttl_*` or `created_at`, an org slug that does not
resolve, and an insufficient org role.

**If you write your own client, check it.** A client that only tests for
`response.error` reads these as successes — the HTTP status is `200` and there is
no `error` member. The `lorekit` CLI's own client checks `result.isError`
(`packages/cli/src/shared/mcp.mjs`); mirror that.

### A call that could not be dispatched → a JSON-RPC error

| JSON-RPC code | Meaning |
|---------------|---------|
| `-32001` | Unauthorized — missing, invalid, or expired token |
| `-32603` | Server fault — a DB outage or an unexpected exception. Not something the model can self-correct from, and safe for a client to retry. A BYOD storage misconfiguration (`LOREKIT_STORAGE_URL` set without `LOREKIT_STORAGE_SERVICE_KEY`) also returns `-32603`, with a message naming the missing variable — that one does not clear on retry; fix the function's secrets |
| `-32700` | Parse error — malformed JSON body |
| `-32601` | Unknown method or tool name |
| `-32003` | Forbidden (authenticated, but not permitted) — a read-only token attempted a write (or vice versa), an account-wide tool on a scoped key, or a scope outside the key's allowlist. The last one covers `memory.*` and, as of this change, `policy.*`/`groom.*` too: `policy.create`/`groom.*`'s target-or-resolved scope, and `policy.update`/`policy.delete`'s STORED scope. It also covers a token limited to selected orgs (`orgs_only`) calling a tool that only acts on the owner's own rows (`memory.purge`, `memory.purge_expired`, `memory.quota`, `memory.protect`, `policy.*`, `groom.*`) or manages the owner's orgs (`org.*`, `member.*`). |

These are the spec's "errors in *finding* the tool […] or any other exceptional
conditions". **Auth-family errors always travel in-band** — HTTP `200` with a
JSON-RPC error carrying the real request id — because a `401` or an `id: null`
makes streamable-HTTP clients retry a session handshake and hang. That is a
hard rule, guarded by `mcp-authz-status.spec.ts`.

`-32040` (a former cap-specific code) **no longer exists**: the cap is
tool-originated and now returns `isError`.

---

## Connecting your agent

The fastest path is `npx @lorekit/cli install` — it scaffolds the `lorekit-memory`, `lorekit-setup`, and `lorekit-groom` skills, wires the MCP server, and installs the lifecycle hooks in one command. See the [CLI README](../packages/cli/README.md) for flags.

For a manual `.mcp.json` entry (any MCP-compatible agent):

```jsonc
{
  "mcpServers": {
    "lorekit": {
      "command": "npx",
      "args": ["-y", "mcp-remote",
               "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/mcp",
               "--header", "Authorization:Bearer lk_rw_<your-token>"]
    }
  }
}
```

Generate a token from the LoreKit dashboard: **Lore Explorer → Connect your agent → Generate new token**.

---

## org.create

Create a new organization. You become its `owner` automatically. The slug must be globally unique and lowercase.

**Auth:** Supabase user JWT required. Not available via API token.

```json
{
  "params": {
    "name": "org.create",
    "arguments": {
      "slug": "my-team",
      "name": "My Team"
    }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `slug` | ✓ | Lowercase unique identifier for the org (letters, digits, hyphens) |
| `name` | ✓ | Human-readable display name |

**Returns:** `{ "id": "<uuid>", "slug": "<slug>", "name": "<name>" }`

---

## org.list

List all organizations you are a member of, with your role in each.

**Auth:** Supabase user JWT required. Not available via API token.

```json
{
  "params": {
    "name": "org.list",
    "arguments": {}
  }
}
```

**Returns:** `{ "entries": [{ "id", "slug", "name", "role", "created_at" }] }`

Roles: `owner`, `admin`, `member`, `viewer`.

---

## org.rename

Rename an organization's display name. Requires `admin` or `owner` role.

**Auth:** Supabase user JWT required. Not available via API token.

```json
{
  "params": {
    "name": "org.rename",
    "arguments": {
      "slug": "my-team",
      "name": "My Team (renamed)"
    }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `slug` | ✓ | The org slug to update |
| `name` | ✓ | New display name |

**Returns:** `{ "slug": "<slug>", "name": "<new-name>" }`

---

## org.delete

Soft-delete an organization. Requires `owner` role. All org-owned lore is immediately hidden from all reads. The deletion is permanent from a user's perspective — no restore via MCP.

**Auth:** Supabase user JWT required. Not available via API token.

```json
{
  "params": {
    "name": "org.delete",
    "arguments": {
      "slug": "my-old-team"
    }
  }
}
```

| Argument | Required | Description |
|----------|----------|-------------|
| `slug` | ✓ | The org slug to delete |

**Returns:** `{ "deleted": true, "slug": "<slug>" }`
