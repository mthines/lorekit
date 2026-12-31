// GENERATED MIRROR — do not edit.
// Source: packages/schemas/src/shared/tool-catalog.ts
// Regenerate: node scripts/codegen/sync-edge-schemas.mjs
// Why: edge functions are self-contained Deno; a bare '@lorekit/schemas/*'
// specifier needs an import map, and the local edge runtime is not given one.
/**
 * The canonical MCP tool catalog — ONE declaration per tool, serving both the
 * wire protocol and the documentation.
 *
 * Two consumers, deliberately:
 *
 *   1. `supabase/functions/mcp/mcp-handler.ts` renders `tools/list` from it
 *      (via `toWireTool`, which drops the docs-only fields and keeps the
 *      name, description, inputSchema and MCP annotations). Before this
 *      module the tool list was an inline literal in that handler.
 *   2. `packages/schemas/src/llms/render.ts` renders the "MCP tools" and
 *      "Permission matrix" sections of `packages/web/public/llms.txt`. Before
 *      this module those 161 lines were hand-maintained markdown that nothing
 *      checked — every argument name, type, and default retyped by hand.
 *
 * Zero imports on purpose. It is mirrored verbatim into
 * `supabase/functions/_shared/schemas/tool-catalog.ts` for the self-contained
 * Deno edge runtime (`node scripts/codegen/sync-edge-schemas.mjs`, guarded by
 * `edge-schema-parity.spec.ts`), and it is read by a generator that runs on a
 * bare checkout with no `node_modules`. A `zod` import would break both.
 *
 * The `permission` field is the docs-side statement of the same fact
 * `packages/mcp-core/src/auth/permissions.ts` enforces at runtime. That module
 * cannot import this one (it is mirrored self-contained too, and a relative
 * import would break its byte-for-byte parity guard), so the two are held
 * together by `tool-catalog-parity.spec.ts` instead — the
 * `audit-vocabulary.spec.ts` pattern, applied for the same reason.
 */

/** Default retention window for `memory.purge`, in days. */
export const PURGE_RETENTION_DAYS_DEFAULT = 30;

/**
 * The permission family a tool belongs to, mirroring `READ_TOOLS` /
 * `WRITE_TOOLS`.
 *
 * `null` means the operation is not gated by TOKEN permission at all. No
 * catalogued tool is null today: `org.*` used to be, when those tools were
 * JWT-only, and they are now gated like any other — read to list, write to
 * mutate. Token permission stays orthogonal to org ROLE: a `lk_rw_*` held by a
 * viewer still cannot rename an org, because `lorekit_org_can` remains the only
 * role→capability source.
 */
export type McpToolPermission = 'read' | 'write' | null;

/** Which auth tiers may call a tool. */
export type McpToolAuth = 'token-or-jwt' | 'jwt-only';

/**
 * Which surfaces expose an operation, and how — the binding that makes this
 * file the single origin of the *operation surface*, not just the MCP wire.
 *
 * Read `rest` as DOCUMENTATION of the binding, never as a projection to
 * generate from. The mapping is many-to-one and not derivable: `GET /memories`
 * and `POST /memories/list` are both `memory.list`, `POST /memories` and
 * `PATCH /memories/:id` are both `memory.write`, and `DELETE /memories` splits
 * into `memory.delete` vs `memory.archive` by the `?force` query parameter
 * (resolved in `rest-tool-name.ts`'s code, not by a table lookup). Several REST
 * routes deliberately have no operation here at all. Which operations exist is
 * a curation decision about agent surface area; the HTTP routes are one way to
 * reach them.
 *
 * `handler` is a NAME, never a function reference: this module is zero-import
 * (see the file header), so it can only name the symbol. The generated dispatch
 * module resolves the name to the real import, and a guard asserts every name
 * here is exported from `supabase/functions/mcp/tools.ts`.
 *
 * The `*Exempt` fields exist so that *absence* from a surface is a declared,
 * reviewable decision rather than a silent omission — which is how
 * `memory.restore` came to be missing from the CLI's stdio server despite both
 * stores supporting it.
 */
export interface SurfaceBinding {
  /** Dispatched by the edge MCP handler (`supabase/functions/mcp/`). */
  readonly mcp: boolean;
  /** Canonical `lorekit` subcommand, or null when the CLI does not expose it. */
  readonly cli: string | null;
  /** Additional accepted command spellings, canonicalised before dispatch. */
  readonly cliAliases?: readonly string[];
  /** Representative REST route. Documentation of the binding — see above. */
  readonly rest?: string | null;
  /** Dispatch symbol NAME exported from `supabase/functions/mcp/tools.ts`. */
  readonly handler: string;
  /** Required when `cli` is null: why that is intentional. */
  readonly cliExempt?: string;
  /** Required when the CLI's local stdio MCP server does not dispatch it. */
  readonly localMcpExempt?: string;
}

/** The subset of JSON Schema the tool inputs actually use. */
export interface JsonSchemaProperty {
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  readonly description?: string;
  readonly items?: { readonly type: string };
  readonly format?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly default?: string | number | boolean;
  /** Closed value vocabulary, e.g. `kind: ['lesson','bus','signal']`. */
  readonly enum?: readonly string[];
}

/**
 * The subset of JSON Schema an `inputSchema` may use — and deliberately NO
 * `oneOf` / `anyOf` / `allOf` at this level.
 *
 * Amazon Bedrock validates every tool definition it is handed and refuses a
 * top-level union outright: `input_schema does not support oneOf, allOf, or
 * anyOf at the top level`. Because that validation rejects the whole REQUEST,
 * one such tool does not degrade to "this tool is unavailable" — it takes the
 * entire `tools/list` down with it, so every Bedrock-hosted agent loses the
 * LoreKit integration completely. `memory.read` shipped exactly that shape in
 * #654 and broke Agent0 in production (2026-09-06).
 *
 * Mutually exclusive argument shapes therefore live in the tool's
 * `description` — which is the half a model actually reads — and are enforced
 * by the handler, which is where they were always enforced anyway. The absence
 * of the field here makes a re-added `oneOf` an excess-property COMPILE error
 * under the catalog's `satisfies`; `tool-catalog-parity.spec.ts` guards the
 * runtime side for anything that reaches the wire past a cast.
 *
 * A union NESTED inside a property is fine — Bedrock rejects only the top
 * level — but nothing here needs one, so the type does not model it.
 */
export interface JsonSchemaObject {
  readonly type: 'object';
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>>;
}

/**
 * The MCP `ToolAnnotations` a tool is advertised with — the behaviour hints a
 * client reads to decide how to present and gate a tool (spec 2025-03-26 and
 * later: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`).
 *
 * All four are REQUIRED here even though the spec makes them optional, because
 * an absent hint takes the spec's default — `readOnlyHint: false`,
 * `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: true` —
 * which is the most dangerous reading of every tool. That is exactly what
 * clients showed while the catalog sent no annotations at all: all 22 tools,
 * `memory.read` and `memory.search` included, rendered as write + destructive.
 * Stating every hint means no tool's classification rests on a default, and a
 * new tool cannot be added without deciding.
 *
 * How each hint is decided:
 *
 *   - `readOnlyHint` — true exactly when `permission === 'read'`
 *     (`tool-catalog-parity.spec.ts` pins the equivalence). Read tools do bump
 *     LoreKit's own read counters (`read_count`, `last_opened_at`); that is
 *     bookkeeping ABOUT the call, not a change to the lore the caller works
 *     with, so it does not make them writes.
 *   - `destructiveHint` — true when the call can delete data or overwrite
 *     existing data in place. Soft-archive (restorable with `memory.restore`),
 *     restore, protect and creating a new record are non-destructive. The spec
 *     calls this hint meaningful only for writes; read tools still state
 *     `false` so a client that reads it unconditionally never sees the default.
 *   - `idempotentHint` — true when repeating the same call with the same
 *     arguments has no further effect. Read tools state `true`.
 *   - `openWorldHint` — false on every tool. Each one acts on LoreKit's own
 *     store and nothing outside it; the spec's own example of a closed-world
 *     tool is a memory tool.
 */
export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export interface McpToolDoc {
  /** Wire name, e.g. `memory.write`. */
  readonly name: string;
  /** Sent verbatim as the MCP `description`. One line, imperative. */
  readonly description: string;
  /** Sent verbatim as the MCP `inputSchema`. */
  readonly inputSchema: JsonSchemaObject;
  /** Sent verbatim as the MCP `annotations`. See `McpToolAnnotations`. */
  readonly annotations: McpToolAnnotations;
  /** Token permission family. `null` only if not token-gated at all. */
  readonly permission: McpToolPermission;
  /** Auth tiers accepted. */
  readonly auth: McpToolAuth;
  /** Which surfaces expose this op, and the handler that backs it. */
  readonly surfaces: SurfaceBinding;
  /** Docs-only: the shape a successful call returns. */
  readonly returns?: string;
  /** Docs-only: caveats worth a paragraph under the argument table. */
  readonly notes?: readonly string[];
}

const scope: JsonSchemaProperty = { type: 'string', description: 'Canonical scope string, e.g. `repo::mthines/lorekit`.' };
/**
 * `scope` as the READ tools take it — optional, with the fallback spelled out.
 *
 * A separate constant rather than a tweak to `scope` above because the two are
 * genuinely different contracts: a WRITE has to be told where the lesson goes
 * (there is no sane default for "where does this belong"), while a read can
 * always widen to everything the caller can see. Sharing one description would
 * make one of the two wrong.
 */
const readScope: JsonSchemaProperty = { type: 'string', description: 'Canonical scope string, e.g. `repo::mthines/lorekit`. OPTIONAL — omit it to search every scope you can see.' };
const key: JsonSchemaProperty = { type: 'string', description: 'Lesson identifier, unique within the scope. Max 512 characters.' };
const limit: JsonSchemaProperty = { type: 'integer', minimum: 1, maximum: 100, default: 50, description: 'Maximum entries to return.' };

/** Annotations for every `permission: 'read'` tool. See `McpToolAnnotations`. */
const READ_ONLY: McpToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Annotations for a `permission: 'write'` tool. Named arguments rather than two
 * positional booleans, so each catalog entry reads as the decision it records.
 */
function writeHints({ destructive, idempotent }: { destructive: boolean; idempotent: boolean }): McpToolAnnotations {
  return { readOnlyHint: false, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: false };
}

/**
 * The EIGHT dimension filters a retention policy (or an inline groom call)
 * can carry (migration 00093) — the same set the Lore Explorer's filter bar
 * offers. Shared by `policy.create`, `policy.update`, `groom.preview` and
 * `groom.run` so the four cannot describe the dimensions differently. `*_mode`
 * defaults match `ListMemoriesBodySchema`'s: `any` for `tags`, `in` for every
 * scalar dimension.
 */
function groomDimensionFilterProperties(clearable: boolean): Record<string, JsonSchemaProperty> {
  const omitSuffix = clearable ? ' Omit to leave unchanged; pass explicit null to clear.' : '';
  const scalar = (label: string, example: string): JsonSchemaProperty => ({
    type: 'array',
    items: { type: 'string' },
    description: `Match lessons whose ${label} is one of these (or, with mode "nin", none of these) — e.g. ${example}.${omitSuffix}`,
  });
  const mode = (label: string, values: readonly string[], def: string): JsonSchemaProperty => ({
    type: 'string', enum: [...values], default: def, description: `How the ${label} filter combines.${omitSuffix}`,
  });
  return {
    tags: { type: 'array', items: { type: 'string' }, description: `Match lessons carrying these labels — combined by \`tags_mode\`.${omitSuffix}` },
    tags_mode: { type: 'string', enum: ['any', 'all', 'none'], default: 'any', description: `"any" (carries at least one), "all" (carries every one), or "none" (carries none).${omitSuffix}` },
    source_agent: scalar('writing agent', '"claude", "aw"'),
    source_agent_mode: mode('source_agent', ['in', 'nin'], 'in'),
    trigger: scalar('write trigger', '"stuck-loop", "pr-webhook"'),
    trigger_mode: mode('trigger', ['in', 'nin'], 'in'),
    kind: scalar('kind', '"lesson", "bus", "signal"'),
    kind_mode: mode('kind', ['in', 'nin'], 'in'),
    host: scalar('owning host', '"reviewer", "aw"'),
    host_mode: mode('host', ['in', 'nin'], 'in'),
    origin_repo: scalar('origin repository', '"owner/repo"'),
    origin_repo_mode: mode('origin_repo', ['in', 'nin'], 'in'),
    origin_branch: scalar('origin branch', '"main", "feat/x"'),
    origin_branch_mode: mode('origin_branch', ['in', 'nin'], 'in'),
    origin_pr: { type: 'array', items: { type: 'string' }, description: `Match lessons from one of these pull-request numbers, as digit strings — e.g. "482".${omitSuffix}` },
    origin_pr_mode: mode('origin_pr', ['in', 'nin'], 'in'),
  };
}

/**
 * Why no `org.*` operation has a `lorekit <verb>` subcommand: org management
 * reaches the CLI through the local stdio MCP server (`lorekit mcp`), which
 * proxies to the REST `/orgs` routes. Stated once and shared by all four rather
 * than repeated, so the four cannot drift into disagreeing about the reason.
 */
const ORG_CLI_EXEMPT = 'org management reaches the CLI via the local stdio MCP server (`lorekit mcp`), not a `lorekit` subcommand';

/**
 * Every tool the MCP server exposes, in the order `tools/list` reports them.
 *
 * Adding a tool means adding it here, with a `surfaces` binding, and adding the
 * named handler to `supabase/functions/mcp/tools.ts`. The dispatch map, the
 * CLI's generated surface artifact, and the docs all derive from this array —
 * `surface-parity.spec.ts` fails when a surface is missed.
 *
 * `as const satisfies` rather than a `: readonly McpToolDoc[]` annotation: the
 * annotation widens every `name` to `string`, which is what forced the dispatch
 * map to be cross-checked by a source regex. Keeping the literal types makes
 * `McpToolName` a real union, so a dispatch map keyed by it rejects a missing or
 * misspelled entry at compile time instead. `satisfies` keeps the interface
 * conformance check the annotation was providing.
 */
export const MCP_TOOLS = [
  {
    name: 'memory.write',
    description: 'Store or update a lesson',
    permission: 'write',
    // Destructive: an upsert onto an existing scope+key overwrites its value in
    // place. Not idempotent: every write bumps the lesson's `seen_count`.
    annotations: writeHints({ destructive: true, idempotent: false }),
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: 'write', rest: 'POST /', handler: 'toolWrite' },
    inputSchema: {
      type: 'object',
      required: ['scope', 'key', 'value'],
      properties: {
        scope,
        key,
        value: { type: 'string', description: 'Lesson body in markdown. Max 64 KB.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Free-form labels, e.g. `["skill::aw", "source::stuck-loop"]`.' },
        source_agent: { type: 'string', description: 'Name of the agent writing this lesson.' },
        trigger: { type: 'string', description: 'What triggered the write: `stuck-loop`, `pr-webhook`, `manual`.' },
        kind: {
          type: 'string',
          enum: ['lesson', 'bus', 'signal'],
          description:
            'The bucket kind: `lesson` (procedural, read every run), `bus` (transient outcome event, read at promotion time), or `signal` (durable per-repo filter, read every run). Omit to have it inferred from a `loop::<host>-lessons` tag.',
        },
        host: {
          type: 'string',
          description:
            'The owning skill or agent (e.g. `reviewer`, `aw`, `ci-auto-fix`). Omit to have it inferred from a `loop::<host>-lessons` tag.',
        },
        created_at: {
          type: 'string',
          format: 'date-time',
          description:
            'Optional ISO 8601 creation date. Use when migrating a pre-existing memory so it is dated by its original time instead of now. Rejected if invalid or in the future. Applies only when the memory is first created.',
        },
        org: {
          type: 'string',
          description:
            'Org slug to write under (org-owned write). Omit to let the scope decide: a scope bound to an org saves there (unless its personal key prefix or `personal` says otherwise), any other scope saves to your personal memories. The response names where it landed in `org`. You must be a write-capable member (member/admin/owner, not viewer) of the org, verified server-side — supplying an org slug you are not authorized for is rejected.',
        },
        personal: {
          type: 'boolean',
          description:
            'When true, save to your personal memories even when the scope is bound to an org. Cannot be combined with `org`.',
        },
        ttl_days: {
          type: 'integer',
          minimum: 1,
          maximum: 365,
          description:
            'Number of days until the memory auto-expires. Omit for a permanent memory. On an update, supplying ttl_days refreshes the expiry; omitting it leaves the existing expiry unchanged — except on an `expected_version` write that revives an expired memory, where omitting it (and `clear_ttl`) clears the past expiry so the memory is live again.',
        },
        clear_ttl: {
          type: 'boolean',
          description:
            'When true, removes the existing expiry and makes the memory permanent again. Takes precedence over ttl_days when both are supplied.',
        },
        origin_repo: {
          type: 'string',
          description:
            'Provenance: the owner/name of the repository this memory was recorded from. Distinct from `scope`, which says where the lesson APPLIES.',
        },
        origin_branch: {
          type: 'string',
          description:
            'Provenance: the git branch this memory was recorded from. Stored verbatim (case-sensitive) so its GitHub link resolves.',
        },
        origin_commit: {
          type: 'string',
          description: 'Provenance: the commit SHA (7-40 hex characters) checked out when this memory was recorded.',
        },
        origin_pr: {
          type: 'integer',
          minimum: 1,
          description:
            'Provenance: the pull request number this memory was recorded from. Combined with origin_repo it renders as a link to the PR.',
        },
        cited: {
          type: 'array',
          items: { type: 'string' },
          description:
            'The lessons that actually shaped this run, as `scope::key` strings — exactly the labels they were injected under — or as memory ids, which keep naming a lesson after its scope or key changes. Name only the ones you applied; an empty or omitted list is the honest answer when none were. Silently ignored where a reference names nothing you can see, so a wrong guess costs nothing and the write always succeeds.',
        },
        attributes: {
          type: 'object',
          description:
            'Open metadata as namespaced keys with scalar values, e.g. `{"ci.run_url": "https://…", "vcs.pr": 482}`. Keys are lowercase and dot-separated; at most 32 keys, each key at most 128 characters and each string value at most 1024. On an update the map is MERGED into what is stored, and a key set to null is removed.',
        },
        content_type: {
          type: 'string',
          enum: ['text/markdown', 'application/json'],
          description:
            'What `value` is. Defaults to `text/markdown`. With `application/json` the value must parse as JSON. Omit on an update to keep the stored type.',
        },
        supersedes: {
          type: 'string',
          description:
            'The id of the memory this one replaces (from `memory.read`). Must name a memory this token can read that has the same owner as the one being written (personal to personal, or the same org); anything else is rejected as not found. Kept on update unless re-supplied.',
        },
        expected_version: {
          type: 'integer',
          minimum: 0,
          description:
            'Optimistic concurrency: the `version` you last read. If the stored version differs, the write is rejected with `version_conflict` (naming the current version) and nothing changes. `0` means the memory must not exist yet. An archived or expired memory counts as absent (version `0`), exactly as reads hide it; an expired one is rewritten in place, and with no `ttl_days` / `clear_ttl` on that write its past expiry is cleared. Omit for an unconditional write.',
        },
        edit: {
          type: 'boolean',
          description:
            'Maintenance edit: change an existing memory without counting it as a new sighting. `seen_count` stays as stored, `tags`, `source_agent` and `trigger` you omit keep their stored values, and a scope+key with no live memory (none, archived, or expired) is refused with `memory_not_found` instead of being created. Use it when fixing a lesson in place (trimming, re-tagging, rewriting a header); omit it when you are recording the lesson again, which is the next sighting.',
        },
      },
    },
    returns:
      '`{ "id": "<uuid>", "created_at": "<iso>", "version": <int> }` — the `id` is stable across updates and is what `supersedes` and `cited` accept; `version` is the content version after this write, the value to pass as `expected_version` next time — plus `"org"` (the org slug the record was saved under, `null` for personal) and optional `"expires_at"` and `"notice"` (when a write fell back to personal because the scope is bound to an org the caller cannot write to).',
    notes: [
      '**Provenance (`origin_*`):** `scope` says where a lesson *applies*; the four `origin_*` fields say where it was *recorded from*. Each is independently optional and the last KNOWN value wins — on an update, a field you omit keeps whatever a previous write recorded rather than being erased. A malformed value is rejected, never silently dropped.',
      '**Record extensions (`attributes`, `content_type`, `supersedes`):** additive, and a write that omits them behaves exactly as before. `attributes` holds metadata no column anticipates — a CI run URL, a PR number, an owning team — under namespaced keys; it is merged on update, so name only the keys you change. `content_type: "application/json"` marks a value a program should parse (a CI result, a structured finding), and the server rejects one that does not parse. `supersedes` links a corrected lesson to the one it replaces, by the old one\u2019s `id`, so the history survives a re-key; the target must have the same owner as the memory being written (personal to personal, or the same org), and any other id, including one you cannot read, is rejected exactly like one that does not exist.',
      '**Versions (`version`, `expected_version`):** every memory starts at version 1 and gains 1 each time its content changes — `value`, `content_type`, `attributes`, `tags`, or `supersedes` being set. A TTL change, a re-write of identical content, archive/restore and read counters do not move it, so a reader can tell a corrected memory from a re-sighted one. Pass `expected_version` to make a write conditional: a mismatch fails with a `version_conflict` error stating the current version, and nothing is written. Re-read, reconcile, and retry with that version.',
      '**Sightings and edits (`seen_count`, `edit`):** a write to an existing key is the next sighting of that lesson and adds 1 to its `seen_count`, the recurrence count that marks a lesson for promotion into a rule. A groomer fixing a lesson in place is not a sighting, so pass `edit: true`: the content changes, the version counts it, `seen_count` does not move, and nothing is created when the key is missing.',
      '**Citations (`cited`):** the one signal read counts cannot produce. A lesson injected at session start is already in your context and is applied without ever being fetched, so LoreKit can measure whether lore was *looked up* but not whether it *worked* — `cited` is where you say so. Each entry is a `scope::key` you were shown; they raise the cited lesson\u2019s `cited_count` and are grouped by the run\u2019s correlation id. Recorded once per run, so a retried write does not inflate anything, and every failure mode is silent: an unknown reference, a self-citation, and anything past 32 entries are dropped and the write still succeeds.',
      '**Scope→org binding:** An org admin can bind a scope (e.g. a repo) — or a WILDCARD prefix such as `repo::owner/*` or `branch::owner/repo::*`, matching every scope under it — to an org. A write under a bound scope with no explicit `org` auto-routes to that org for write-capable members (unless it passes `personal: true`, the record was first saved that way, or its key starts with one of the binding\u2019s personal key prefixes), resolved MOST-SPECIFIC-WINS when several bindings match (an exact scope beats any wildcard; a longer wildcard prefix beats a shorter one). A non-member\u2019s write falls back to personal (never rejected) with a `notice` \u2014 except from a token limited to selected orgs (`orgs_only`), which may not write personal memories: that write is refused, so pass `org`.',
    ],
  },
  {
    name: 'memory.read',
    description:
      'Read one lesson by `key`, or several at once by `refs`. Pass exactly one of those two shapes: `key` (optionally narrowed with `scope`), or `refs` alone — a call carrying both is rejected, and so is one carrying neither. `scope` is optional: omit it and the key is resolved across every scope you can see, preferring the most specific one.',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: 'show', rest: 'GET /:id', handler: 'toolRead' },
    inputSchema: {
      type: 'object',
      // NO top-level `required` and NO top-level union. `refs` is mutually
      // exclusive with `key`, so neither can be unconditionally required —
      // `required: ['key']` would advertise a schema under which no legal batch
      // call exists. JSON Schema spells the alternative `oneOf`, and this entry
      // did until Bedrock rejected it; `JsonSchemaObject` carries the why. The
      // rule lives in `description` now, and `toolRead` enforces it either way:
      // both shapes gets `refs cannot be combined with scope and key`, neither
      // gets `key is required`.
      //
      // `scope` was never the thing that made this un-`required`-able, and as
      // of the unscoped-read change it is not required in EITHER shape.
      properties: {
        scope: readScope,
        key,
        refs: { type: 'array', items: { type: 'string' }, description: 'Batch mode: one or more `scope::key` references, fetched in a single call. Cannot be combined with `scope`/`key`. Each entry is parsed by the same reference grammar `memory.write`\'s `cited` field uses (`scope::key`, verbatim scope — never lowercased). Silently truncated past 32 entries.' },
      },
    },
    returns: '`{ "id": "<uuid>", "value": "<markdown>", "updated_at": "<iso>", "scope": "<scope>", "version": <int> }` or `null` if not found. `id` is the record\u2019s stable identity — the value `supersedes` and `cited` accept. `version` is its content version (see `memory.write`\u2019s `expected_version`). `attributes`, `content_type` and `supersedes` appear only when they hold something other than their default (an empty map, `text/markdown`, no link). `superseded_by` lists the ids of the live memories you can read whose `supersedes` names this one \u2014 present only when there is at least one, and a sign this memory has been corrected. `scope` names the scope that ANSWERED — always present, so an unscoped read can tell a `global` hit from a `repo::…` one. When the key also existed in other scopes, an additional `other_scopes` array names them in precedence order; it is omitted entirely when the key was unambiguous. With `refs`, instead returns `{ "entries": [{ "id", "scope", "key", "value", "updated_at", "version" }], "missing": ["scope::key", …] }` (each entry carrying `superseded_by` the same way) — `missing` names every well-formed reference within the first 32 that matched no lesson.',
    notes: [
      '**Scope is optional.** `memory.read { key }` with no scope resolves that key across every scope you can see and returns the most specific match — `project` beats `branch` beats `repo` beats `global`, with ties broken by most-recently-updated then scope ascending. This is the shape to use when a key reached you through a session-start injection and you do not know which scope it came from. Pass `scope` when you DO know it: it is one indexed row instead of a fan-out, and it removes the ambiguity entirely. Either way the response names the scope that answered.',
      '**Exactly one of two argument shapes is required:** `key` (optionally with `scope`) for a single read, **or** `refs` alone for a batch read. They cannot be combined — a call carrying both is rejected, and so is one carrying neither. No argument is required on its own, which is why none is marked required above: the table cannot express "one of these two groups", so this rule is the whole of it. The schema deliberately does NOT advertise the alternatives as a top-level `oneOf` either — Amazon Bedrock rejects a tool whose `input_schema` carries one, and it fails the entire request rather than that one tool. Both shapes are validated by the server on every call regardless.',
      '**Batch reads (`refs`):** name only the `scope::key` references you actually need for this run — fewer round trips than one `memory.read` per lesson, at the cost of one call reaching into more than one scope. Each ref resolves independently rather than failing the whole call: one that is well-formed but matches no lesson is named in `missing`, while one that is not valid `scope::key` at all — and every ref past the 32nd — is dropped silently and appears nowhere. So `missing` is a not-found list, never a malformed-input list and never a truncation report: if you send more than 32 refs, compare `entries` + `missing` against what you sent to see what was cut. A `refs` that is not a non-empty array is rejected outright.',
    ],
  },
  {
    name: 'memory.list',
    description: 'List lessons, for one scope or across every scope you can see',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: 'list', cliAliases: ['ls'], rest: 'GET /', handler: 'toolList' },
    inputSchema: {
      type: 'object',
      // `scope` is deliberately NOT required. It used to be, which made MCP the
      // one read surface an agent could not use without already knowing a scope
      // name — `GET /memories` and `lorekit list` have always been account-wide
      // by default, so this was a transport disagreeing with its own siblings.
      properties: {
        scope: readScope,
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter to entries carrying ANY of these labels (OR).' },
        key_prefix: { type: 'string', description: 'Filter to entries whose `key` starts with this prefix, to read a group of related lessons, e.g. `user::influences::sleep-token/drums`. Case-insensitive; every character is literal (no wildcards). 1 to 512 characters. Combines with the other filters.' },
        limit,
        cursor: { type: 'string', description: 'Opaque cursor from a previous response\'s `nextCursor`. Omit to start from the first page. Ignored when `order` is `rank` (ranked mode returns a single bounded page; `hasMore` is always false and `nextCursor` always null).' },
        order: { type: 'string', enum: ['recency', 'rank'], default: 'recency', description: 'recency (default, updated_at desc + cursor pagination) or rank (salience+recency; bounded top-N, no cursor). Note: rank results are MMR-diversified, so they are NOT strictly score-descending — a more diverse lower-scored lesson can precede a higher-scored near-duplicate.' },
        kind: { type: 'string', enum: ['lesson', 'bus', 'signal'], description: 'Filter to one bucket family: `lesson` (procedural, read every run), `bus` (transient outcome event), or `signal` (durable per-repo filter). Rows written before the taxonomy existed have no kind and are excluded when this is set.' },
        host: { type: 'string', description: 'Filter to the owning skill or agent, e.g. `reviewer`, `aw`, `ci-auto-fix`. Combine with `kind` to read exactly one bucket ("lessons for host reviewer").' },
        view: { type: 'string', enum: ['full', 'summary'], default: 'full', description: 'full (default) returns each entry\'s complete `value`. summary omits `value` and returns `value_bytes` + a 200-character `preview` instead — the cheap discovery read for deciding WHICH lessons to then fetch with `memory.read`.' },
        group_by: { type: 'string', enum: ['sig'], description: 'sig returns `{ "groups": [{ "scope", "sig", "records", "seen_count", "prs", "globs" }], "truncated": boolean }` instead of entries: lessons whose key differs only in its `@<glob>` suffix fold into one group, with `seen_count` summed and `prs` the distinct origin PRs, busiest first. Shows that one class of lesson keeps recurring across sibling packages. Reads at most the 1000 most recently updated lessons (`truncated` says so); `limit`, `cursor`, `order` and `view` are ignored.' },
      },
    },
    returns: '`{ "entries": [{ "scope", "key", "value", "tags", "updated_at", "version" }], "hasMore": boolean, "nextCursor": string | null }` — plus `superseded_by` on an entry that a newer memory supersedes (superseded entries are still listed, only marked) — every entry names its own `scope`, so an unscoped listing stays readable; newest-first (recency mode) or ranked by salience+recency then MMR-diversified (rank mode). Because rank mode diversifies, entries are NOT strictly score-descending — a more diverse lower-scored lesson can precede a higher-scored near-duplicate. Pass `nextCursor` back as `cursor` to paginate — recency mode only. Rank mode is a single bounded top-N page: `hasMore` is always false and `nextCursor` always null. With `view: "summary"` each entry is `{ "scope", "key", "tags", "updated_at", "value_bytes", "preview" }` — `value` is omitted entirely.',
  },
  {
    name: 'memory.delete',
    description:
      'Soft-archive a lesson (default) or hard-delete it (force: true). Archived lessons are hidden from reads but can be restored.',
    permission: 'write',
    // Destructive: `force: true` hard-deletes, unrecoverably.
    annotations: writeHints({ destructive: true, idempotent: true }),
    auth: 'token-or-jwt',
    // `?force=true` is what tells this apart from `memory.archive` on the same route.
    surfaces: { mcp: true, cli: 'delete', cliAliases: ['rm'], rest: 'DELETE /?force=true', handler: 'toolDelete' },
    inputSchema: {
      type: 'object',
      required: ['scope', 'key'],
      properties: {
        scope,
        key,
        force: { type: 'boolean', default: false, description: 'Hard-delete immediately (unrecoverable). Defaults to false (soft-archive).' },
        org: {
          type: 'string',
          description:
            'Org slug to delete under (org-owned delete). Omit for a personal memory. Soft-archive requires a member/admin/owner role; hard-delete (force: true) requires admin/owner — verified server-side.',
        },
      },
    },
    returns:
      '`{ "deleted": boolean, "archived": boolean }` — soft-archive returns `{ deleted: false, archived: true }`, hard-delete returns `{ deleted: true, archived: false }`, both `false` when the lesson was not found.',
  },
  {
    name: 'memory.search',
    description: 'Full-text search across lessons',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: 'search', cliAliases: ['grep'], rest: 'POST /search', handler: 'toolSearch' },
    inputSchema: {
      type: 'object',
      // `q` is optional because `paths` can stand in for it; the handler refuses a call with neither
      // (no top-level `anyOf` — see decisions.md).
      properties: {
        q: { type: 'string', description: 'Full-text query. Required unless `paths` is given.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Changed repo paths, e.g. the files of a PR. Keeps only lessons whose key ends in `@<glob>` and that glob covers one of the paths (`lib/**` covers `lib/a/b.ts`), and applies that BEFORE `limit`, so a lesson that text relevance would rank sixth is still returned. Ordered most specific first: the glob covering the most paths, then the deepest, then `seen_count`, then `updated_at`. A lesson key with no `@<glob>` never matches. Returns one bounded page: `cursor` is refused with it. At most 1000 paths.',
        },
        per_glob_limit: { type: 'integer', minimum: 1, maximum: 100, default: 2, description: 'With `paths`: the most lessons one glob may contribute, so one busy package cannot take every slot of a cross-package change.' },
        scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Scopes to search. Accepts an owner-level wildcard, e.g. `repo::mthines/*` — the only tool that does.',
        },
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter to entries carrying ALL of these labels (AND).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Maximum entries to return.' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous response\'s `nextCursor`. Omit to start from the first page.' },
      },
    },
    returns: '`{ "entries": [{ "key", "value", "scope", "tags", "rank", "version" }], "hasMore": boolean, "nextCursor": string | null }` — plus `superseded_by` on an entry that a newer memory supersedes (superseded entries are still returned, only marked). Pass `nextCursor` back as `cursor` to retrieve the next page. With `paths` the result is a single bounded page: `hasMore` is always false and `nextCursor` always null.',
  },
  {
    name: 'memory.archive',
    description: 'Soft-archive a lesson. Archived lessons are hidden from reads but can be restored via memory.restore.',
    permission: 'write',
    // Not destructive: a soft-archive loses nothing and `memory.restore` undoes it.
    annotations: writeHints({ destructive: false, idempotent: true }),
    auth: 'token-or-jwt',
    // Same route as `memory.delete`, distinguished by the ABSENCE of `?force=true`.
    surfaces: { mcp: true, cli: 'archive', rest: 'DELETE /', handler: 'toolArchive' },
    inputSchema: {
      type: 'object',
      required: ['scope', 'key'],
      properties: {
        scope,
        key,
        org: { type: 'string', description: 'Org slug whose record to archive. Omit for your own record.' },
      },
    },
    returns: '`{ "archived": true }` if found and archived, `{ "archived": false }` if already archived or not found.',
  },
  {
    name: 'memory.scopes',
    description:
      'List every scope in the store with how many active memories it holds and when it was last '
      + 'written to — the inventory to consult when you do not already know which scope to read. '
      + 'Takes no arguments and is store-wide, NOT limited to any working directory. The other '
      + 'read tools answer questions about lore; this one answers "what is there?" — reach for it '
      + 'when you want to NAME a scope, to narrow a list or to decide where a write belongs.',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: 'scopes', rest: 'GET /scopes', handler: 'toolScopes' },
    inputSchema: { type: 'object', properties: {} },
    returns: '`{ "scopes": [{ "scope", "count", "last_activity" }] }`, sorted by count desc then scope asc (busiest scope first). `count` is active (non-archived, non-expired) memories; `last_activity` is the newest `created_at` among them, or `null`.',
  },
  {
    name: 'memory.quota',
    description:
      'How many active memories you hold against your plan\'s cap, and how many writes are left before '
      + 'memory.write is refused with memory_cap. Takes no arguments. Check it before a bulk write or '
      + 'a migration instead of discovering the cap from a failed write.',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: 'quota',
      rest: 'GET /quota',
      handler: 'toolQuota',
      localMcpExempt: 'server-side plan and memory cap; the offline store has no limit',
    },
    inputSchema: { type: 'object', properties: {} },
    returns:
      '`{ "plan", "personal": { "count", "limit", "remaining" }, "org_count", "total" }`. `personal` is the '
      + 'pair the cap enforces; org-owned memories count against each org\'s own cap, so `org_count` is '
      + 'reported beside it and not subtracted from `remaining`. A token narrowed to `personal` or to selected orgs '
      + 'sees `org_count` and `total` over only the orgs it reaches. A service-role caller has no user and is refused.',
  },
  {
    name: 'memory.list_archived',
    description: 'List archived (soft-deleted) lessons, for one scope or across every scope you can see',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: null,
      cliExempt: 'surfaced as a flag on an existing command — `lorekit list --archived` — not a command of its own',
      rest: 'GET /?archived=true',
      handler: 'toolListArchived',
      localMcpExempt: 'reachable through memory.list\'s archived filter on the offline store',
    },
    // `scope` optional for the same reason as `memory.list`, whose
    // `?archived=true` form this is the MCP twin of — the two must not disagree
    // about whether a scope is needed to look at the same rows. `tags` carries
    // `memory.list`'s exact semantics (ANY, OR) for the same reason.
    inputSchema: {
      type: 'object',
      properties: {
        scope: readScope,
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter to entries carrying ANY of these labels (OR).' },
        limit,
      },
    },
    returns: '`{ "entries": [{ "scope", "key", "value", "tags", "updated_at", "archived_at" }] }` — every entry names its own `scope`, so an unscoped listing stays readable.',
  },
  {
    name: 'memory.restore',
    description: 'Restore an archived lesson back to active',
    permission: 'write',
    annotations: writeHints({ destructive: false, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: 'restore', rest: 'POST /restore', handler: 'toolRestore' },
    inputSchema: {
      type: 'object',
      required: ['scope', 'key'],
      properties: {
        scope,
        key,
        org: { type: 'string', description: 'Org slug whose record to restore. Omit for your own record.' },
      },
    },
    returns: '`{ "restored": true }` if restored, `{ "restored": false }` if already active or not found.',
  },
  {
    name: 'memory.purge',
    description: `Permanently delete archived lessons older than retention_days (default ${PURGE_RETENTION_DAYS_DEFAULT}). Unrecoverable.`,
    permission: 'write',
    // Destructive: permanently deletes archived lessons.
    annotations: writeHints({ destructive: true, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: 'purge',
      rest: 'POST /purge',
      handler: 'toolPurge',
      localMcpExempt: 'account-wide sweep against server-side state; the offline store has no equivalent',
    },
    inputSchema: {
      type: 'object',
      properties: {
        retention_days: {
          type: 'integer',
          minimum: 1,
          maximum: 365,
          default: PURGE_RETENTION_DAYS_DEFAULT,
          description: 'Only purge archived lessons older than this many days.',
        },
      },
    },
    returns: '`{ "purged": <count> }`',
  },
  {
    name: 'memory.purge_expired',
    description: 'Permanently delete all TTL-expired memories for the current user. Unrecoverable.',
    permission: 'write',
    // Destructive: permanently deletes TTL-expired lessons.
    annotations: writeHints({ destructive: true, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: 'purge-expired',
      rest: 'POST /purge-expired',
      handler: 'toolPurgeExpired',
      localMcpExempt: 'account-wide sweep against server-side state; the offline store has no equivalent',
    },
    inputSchema: { type: 'object', properties: {} },
    returns: '`{ "purged": <count> }`',
  },
  {
    name: 'org.create',
    description:
      'Create a new organization. You become its owner automatically. The slug must be globally unique and lowercase.',
    permission: 'write',
    // Not idempotent: a repeated call is refused on the now-taken slug.
    annotations: writeHints({ destructive: false, idempotent: false }),
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: null, cliExempt: ORG_CLI_EXEMPT, rest: 'POST /orgs', handler: 'toolOrgCreate' },
    inputSchema: {
      type: 'object',
      required: ['slug', 'name'],
      properties: {
        slug: { type: 'string', description: 'Unique lowercase org identifier, e.g. "my-team"' },
        name: { type: 'string', description: 'Human-readable display name' },
      },
    },
    returns: '`{ "id", "slug", "name" }`',
  },
  {
    name: 'org.list',
    description: 'List all organizations you are a member of, with your role in each.',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: null, cliExempt: ORG_CLI_EXEMPT, rest: 'GET /orgs', handler: 'toolOrgList' },
    inputSchema: { type: 'object', properties: {} },
    returns: '`{ "entries": [{ "id", "slug", "name", "role", "created_at" }] }` — roles: `owner`, `admin`, `member`, `viewer`.',
  },
  {
    name: 'org.rename',
    description: "Rename an organization's display name. Requires admin or owner role.",
    permission: 'write',
    // Destructive: overwrites the display name in place.
    annotations: writeHints({ destructive: true, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: null, cliExempt: ORG_CLI_EXEMPT, rest: 'PATCH /orgs/:slug', handler: 'toolOrgRename' },
    inputSchema: {
      type: 'object',
      required: ['slug', 'name'],
      properties: {
        slug: { type: 'string', description: 'The org slug to update' },
        name: { type: 'string', description: 'New display name' },
      },
    },
    returns: '`{ "id", "slug", "name" }`',
  },
  {
    name: 'org.delete',
    description:
      'Delete an organization. Requires owner role. Soft-deletes the org — all org lore is immediately hidden from reads. Unrecoverable via MCP.',
    permission: 'write',
    // Destructive: the org and its lore are gone from reads, unrecoverably via MCP.
    annotations: writeHints({ destructive: true, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: { mcp: true, cli: null, cliExempt: ORG_CLI_EXEMPT, rest: 'DELETE /orgs/:slug', handler: 'toolOrgDelete' },
    inputSchema: {
      type: 'object',
      required: ['slug'],
      properties: { slug: { type: 'string', description: 'The org slug to delete' } },
    },
    returns: '`{ "deleted": true, "slug": "<slug>" }`',
  },
  {
    name: 'policy.list',
    description: 'List every retention policy you own',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: 'policy',
      rest: 'GET /policies',
      handler: 'toolPolicyList',
      localMcpExempt: 'server-side retention_policies table; the offline store has no equivalent',
    },
    inputSchema: { type: 'object', properties: {} },
    returns: '`{ "entries": [{ "id", "scope", "name", "mode", "enabled", "min_age_days", "unseen_days", "max_seen_count", "max_read_count", "max_opened_count", "created_at", "updated_at" }] }`',
  },
  {
    name: 'policy.create',
    description: 'Create a scoped retention policy that auto-archives (never hard-deletes) matching lessons',
    permission: 'write',
    // Not idempotent: policies have no natural key, so a repeat creates a duplicate.
    annotations: writeHints({ destructive: false, idempotent: false }),
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: null,
      cliExempt: 'an action of the `lorekit policy` command',
      rest: 'POST /policies',
      handler: 'toolPolicyCreate',
      localMcpExempt: 'server-side retention_policies table; the offline store has no equivalent',
    },
    inputSchema: {
      type: 'object',
      required: ['scope', 'name'],
      properties: {
        scope,
        name: { type: 'string', description: 'Human-readable name for the policy.' },
        mode: { type: 'string', enum: ['review', 'auto'], default: 'review', description: '`review` — surfaced for a human to run manually. `auto` — swept nightly, if enabled.' },
        enabled: { type: 'boolean', default: false, description: 'Whether `auto` mode is active. Always starts false, even when mode is `auto`.' },
        min_age_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match only lessons at least this many days old.' },
        unseen_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count). A never-opened lesson is measured from its creation date, so it matches only once it is itself this old.' },
        max_seen_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons that have recurred at most this many times.' },
        max_read_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned.' },
        max_opened_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means "nothing ever chose this" rather than "this lesson happens to live in a narrow scope". Backfilled over the whole recorded history, so it carries no cutover caveat.' },
        ...groomDimensionFilterProperties(false),
      },
    },
    returns: 'The created policy object.',
    notes: ['Every condition is AND-ed together; a policy with no conditions at all matches every non-protected lesson in scope.'],
  },
  {
    name: 'policy.update',
    description: 'Update a retention policy. Every field but id is optional',
    permission: 'write',
    // Destructive: overwrites the policy's conditions in place.
    annotations: writeHints({ destructive: true, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: null,
      cliExempt: 'an action of the `lorekit policy` command',
      rest: 'PATCH /policies/:id',
      handler: 'toolPolicyUpdate',
      localMcpExempt: 'server-side retention_policies table; the offline store has no equivalent',
    },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'The policy id to update.' },
        name: { type: 'string', description: 'New name for the policy.' },
        mode: { type: 'string', enum: ['review', 'auto'], description: '`review` — surfaced for a human to run manually. `auto` — swept nightly, if enabled.' },
        enabled: { type: 'boolean', description: 'Whether `auto` mode is active.' },
        min_age_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match only lessons at least this many days old. Omit to leave unchanged; pass explicit null to clear.' },
        unseen_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count); a never-opened lesson is measured from its creation date. Omit to leave unchanged; pass explicit null to clear.' },
        max_seen_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons that have recurred at most this many times. Omit to leave unchanged; pass explicit null to clear.' },
        max_read_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned. Omit to leave unchanged; pass explicit null to clear.' },
        max_opened_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means "nothing ever chose this" rather than "this lesson happens to live in a narrow scope". Backfilled over the whole recorded history, so it carries no cutover caveat. Omit to leave unchanged; pass explicit null to clear.' },
        ...groomDimensionFilterProperties(true),
      },
    },
    returns: 'The updated policy object.',
    notes: ['An omitted field is left unchanged; an explicit `null` clears that condition.'],
  },
  {
    name: 'policy.delete',
    description: 'Delete a retention policy. Deletes the rule only — never touches the lessons it matched',
    permission: 'write',
    // Destructive: hard-deletes the rule (never the lessons it matched).
    annotations: writeHints({ destructive: true, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: null,
      cliExempt: 'an action of the `lorekit policy` command',
      rest: 'DELETE /policies/:id',
      handler: 'toolPolicyDelete',
      localMcpExempt: 'server-side retention_policies table; the offline store has no equivalent',
    },
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: 'The policy id to delete.' } } },
    returns: '`{ "deleted": boolean }`',
  },
  {
    name: 'groom.preview',
    description: 'Preview the lessons a saved policy or an inline condition set would archive, without changing anything',
    permission: 'read',
    annotations: READ_ONLY,
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: 'groom',
      rest: 'POST /groom/preview',
      handler: 'toolGroomPreview',
      localMcpExempt: 'server-side candidate query against retention_policies + memories; the offline store has no equivalent',
    },
    inputSchema: {
      type: 'object',
      properties: {
        policy_id: { type: 'string', description: 'Preview an existing saved policy. Mutually exclusive with `scope`/conditions.' },
        scope,
        min_age_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match only lessons at least this many days old.' },
        unseen_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count). A never-opened lesson is measured from its creation date, so it matches only once it is itself this old.' },
        max_seen_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons that have recurred at most this many times.' },
        max_read_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned.' },
        max_opened_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means "nothing ever chose this" rather than "this lesson happens to live in a narrow scope". Backfilled over the whole recorded history, so it carries no cutover caveat.' },
        ...groomDimensionFilterProperties(false),
      },
    },
    returns: '`{ "count": <number>, "keys": [{ "scope", "key" }] }` — the SAME candidates `groom.run` would archive.',
    notes: ['Pass either `policy_id` or `scope` (with optional conditions), never both.'],
  },
  {
    name: 'groom.run',
    description: 'Archive every lesson a saved policy or an inline condition set matches. Soft-archive only — never hard-deletes',
    permission: 'write',
    // Not destructive: soft-archive only, and every archived key is returned for
    // `memory.restore`. Same reasoning as `memory.archive`.
    annotations: writeHints({ destructive: false, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: null,
      cliExempt: 'the `--run` mode of `lorekit groom` (`groom.preview` claims the `groom` binding)',
      rest: 'POST /groom/run',
      handler: 'toolGroomRun',
      localMcpExempt: 'server-side candidate query against retention_policies + memories; the offline store has no equivalent',
    },
    inputSchema: {
      type: 'object',
      properties: {
        policy_id: { type: 'string', description: 'Run an existing saved policy. Mutually exclusive with `scope`/conditions.' },
        scope,
        min_age_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match only lessons at least this many days old.' },
        unseen_days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count). A never-opened lesson is measured from its creation date, so it matches only once it is itself this old.' },
        max_seen_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons that have recurred at most this many times.' },
        max_read_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned.' },
        max_opened_count: { type: 'integer', minimum: 0, maximum: 100000, description: 'Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means "nothing ever chose this" rather than "this lesson happens to live in a narrow scope". Backfilled over the whole recorded history, so it carries no cutover caveat.' },
        ...groomDimensionFilterProperties(false),
      },
    },
    returns: '`{ "archived": <count>, "keys": [{ "scope", "key" }] }`',
    notes: ['Resolves and archives the SAME candidates `groom.preview` shows, in one transaction. Archived lessons are recoverable via `memory.restore`.'],
  },
  {
    name: 'memory.protect',
    description: 'Mark or unmark a lesson as protected — excluded from every grooming candidate set regardless of policy',
    permission: 'write',
    annotations: writeHints({ destructive: false, idempotent: true }),
    auth: 'token-or-jwt',
    surfaces: {
      mcp: true,
      cli: 'protect',
      rest: 'POST /protect',
      handler: 'toolProtect',
      localMcpExempt: 'the offline store has no protected column in v1',
    },
    inputSchema: {
      type: 'object',
      required: ['scope', 'key', 'protected'],
      properties: { scope, key, protected: { type: 'boolean', description: 'true to protect, false to unprotect.' } },
    },
    returns: '`{ "protected": boolean }`',
  },
] as const satisfies readonly McpToolDoc[];

/**
 * Every operation name the catalog declares — a literal union, not `string`.
 *
 * This is what lets a dispatch map be typed `Record<MemoryToolName, Handler>`,
 * so a missing entry is a compile error and a misspelled one an excess-property
 * error. Splitting by prefix mirrors the two dispatch maps the MCP handler keeps
 * (memory tools take a `userId`; org tools are role-gated inside their RPCs).
 */
export type McpToolName = (typeof MCP_TOOLS)[number]['name'];
export type MemoryToolName = Extract<McpToolName, `memory.${string}`>;
export type OrgToolName = Extract<McpToolName, `org.${string}`>;
/**
 * `policy.*` + `groom.*` — the retention family. Split out from `memory.*`
 * because `gen-surfaces.mjs`'s dispatch grouping used to be prefix-only and
 * silently dropped these two prefixes from every dispatch map (see the edge
 * `-32601` bug this type was added to fix); kept as its own union so a THIRD
 * missed prefix in the future fails the same way — a compile error, not a
 * silent gap.
 */
export type RetentionToolName = Extract<McpToolName, `policy.${string}` | `groom.${string}`>;

/** Every tool name the catalog declares, in wire order. */
export const MCP_TOOL_NAMES: readonly string[] = MCP_TOOLS.map((t) => t.name);

/** The wire shape for a `tools/list` entry — docs-only fields dropped. */
export interface WireTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly annotations: McpToolAnnotations;
}

/** Project a catalog entry onto the MCP wire shape. */
export function toWireTool(tool: McpToolDoc): WireTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
  };
}

/** The full `tools/list` payload. */
export function wireTools(): readonly WireTool[] {
  return MCP_TOOLS.map(toWireTool);
}
