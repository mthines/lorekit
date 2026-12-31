// GENERATED — do not edit.
// Source: packages/schemas/src/shared/tool-catalog.ts
// Regenerate: node scripts/codegen/gen-surfaces.mjs
//
// Edit the catalog's `surfaces` bindings, not this file. `--check` fails CI
// when the two disagree.

/** Every catalog op, in `tools/list` wire order. */
export const MCP_TOOL_NAMES = [
  "memory.write",
  "memory.read",
  "memory.list",
  "memory.delete",
  "memory.search",
  "memory.archive",
  "memory.scopes",
  "memory.quota",
  "memory.list_archived",
  "memory.restore",
  "memory.purge",
  "memory.purge_expired",
  "org.create",
  "org.list",
  "org.rename",
  "org.delete",
  "policy.list",
  "policy.create",
  "policy.update",
  "policy.delete",
  "groom.preview",
  "groom.run",
  "memory.protect"
];

/** The `memory.*` family — dispatched against a store (local or remote). */
export const MEMORY_TOOL_NAMES = [
  "memory.write",
  "memory.read",
  "memory.list",
  "memory.delete",
  "memory.search",
  "memory.archive",
  "memory.scopes",
  "memory.quota",
  "memory.list_archived",
  "memory.restore",
  "memory.purge",
  "memory.purge_expired",
  "memory.protect"
];

/** The `org.*` family — always proxied to the REST API, never the local store. */
export const ORG_TOOL_NAMES = [
  "org.create",
  "org.list",
  "org.rename",
  "org.delete"
];

/**
 * The `tools/list` payload: name, description, inputSchema and MCP
 * annotations per op.
 * Identical projection to the edge server's, from the same declaration, so the
 * local stdio server and the hosted server advertise the same contract.
 */
export const MCP_TOOL_DEFS = [
  {
    "name": "memory.write",
    "description": "Store or update a lesson",
    "inputSchema": {
      "type": "object",
      "required": [
        "scope",
        "key",
        "value"
      ],
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "key": {
          "type": "string",
          "description": "Lesson identifier, unique within the scope. Max 512 characters."
        },
        "value": {
          "type": "string",
          "description": "Lesson body in markdown. Max 64 KB."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Free-form labels, e.g. `[\"skill::aw\", \"source::stuck-loop\"]`."
        },
        "source_agent": {
          "type": "string",
          "description": "Name of the agent writing this lesson."
        },
        "trigger": {
          "type": "string",
          "description": "What triggered the write: `stuck-loop`, `pr-webhook`, `manual`."
        },
        "kind": {
          "type": "string",
          "enum": [
            "lesson",
            "bus",
            "signal"
          ],
          "description": "The bucket kind: `lesson` (procedural, read every run), `bus` (transient outcome event, read at promotion time), or `signal` (durable per-repo filter, read every run). Omit to have it inferred from a `loop::<host>-lessons` tag."
        },
        "host": {
          "type": "string",
          "description": "The owning skill or agent (e.g. `reviewer`, `aw`, `ci-auto-fix`). Omit to have it inferred from a `loop::<host>-lessons` tag."
        },
        "created_at": {
          "type": "string",
          "format": "date-time",
          "description": "Optional ISO 8601 creation date. Use when migrating a pre-existing memory so it is dated by its original time instead of now. Rejected if invalid or in the future. Applies only when the memory is first created."
        },
        "org": {
          "type": "string",
          "description": "Org slug to write under (org-owned write). Omit to let the scope decide: a scope bound to an org saves there (unless its personal key prefix or `personal` says otherwise), any other scope saves to your personal memories. The response names where it landed in `org`. You must be a write-capable member (member/admin/owner, not viewer) of the org, verified server-side — supplying an org slug you are not authorized for is rejected."
        },
        "personal": {
          "type": "boolean",
          "description": "When true, save to your personal memories even when the scope is bound to an org. Cannot be combined with `org`."
        },
        "ttl_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 365,
          "description": "Number of days until the memory auto-expires. Omit for a permanent memory. On an update, supplying ttl_days refreshes the expiry; omitting it leaves the existing expiry unchanged — except on an `expected_version` write that revives an expired memory, where omitting it (and `clear_ttl`) clears the past expiry so the memory is live again."
        },
        "clear_ttl": {
          "type": "boolean",
          "description": "When true, removes the existing expiry and makes the memory permanent again. Takes precedence over ttl_days when both are supplied."
        },
        "origin_repo": {
          "type": "string",
          "description": "Provenance: the owner/name of the repository this memory was recorded from. Distinct from `scope`, which says where the lesson APPLIES."
        },
        "origin_branch": {
          "type": "string",
          "description": "Provenance: the git branch this memory was recorded from. Stored verbatim (case-sensitive) so its GitHub link resolves."
        },
        "origin_commit": {
          "type": "string",
          "description": "Provenance: the commit SHA (7-40 hex characters) checked out when this memory was recorded."
        },
        "origin_pr": {
          "type": "integer",
          "minimum": 1,
          "description": "Provenance: the pull request number this memory was recorded from. Combined with origin_repo it renders as a link to the PR."
        },
        "cited": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "The lessons that actually shaped this run, as `scope::key` strings — exactly the labels they were injected under — or as memory ids, which keep naming a lesson after its scope or key changes. Name only the ones you applied; an empty or omitted list is the honest answer when none were. Silently ignored where a reference names nothing you can see, so a wrong guess costs nothing and the write always succeeds."
        },
        "attributes": {
          "type": "object",
          "description": "Open metadata as namespaced keys with scalar values, e.g. `{\"ci.run_url\": \"https://…\", \"vcs.pr\": 482}`. Keys are lowercase and dot-separated; at most 32 keys, each key at most 128 characters and each string value at most 1024. On an update the map is MERGED into what is stored, and a key set to null is removed."
        },
        "content_type": {
          "type": "string",
          "enum": [
            "text/markdown",
            "application/json"
          ],
          "description": "What `value` is. Defaults to `text/markdown`. With `application/json` the value must parse as JSON. Omit on an update to keep the stored type."
        },
        "supersedes": {
          "type": "string",
          "description": "The id of the memory this one replaces (from `memory.read`). Must name a memory this token can read that has the same owner as the one being written (personal to personal, or the same org); anything else is rejected as not found. Kept on update unless re-supplied."
        },
        "expected_version": {
          "type": "integer",
          "minimum": 0,
          "description": "Optimistic concurrency: the `version` you last read. If the stored version differs, the write is rejected with `version_conflict` (naming the current version) and nothing changes. `0` means the memory must not exist yet. An archived or expired memory counts as absent (version `0`), exactly as reads hide it; an expired one is rewritten in place, and with no `ttl_days` / `clear_ttl` on that write its past expiry is cleared. Omit for an unconditional write."
        },
        "edit": {
          "type": "boolean",
          "description": "Maintenance edit: change an existing memory without counting it as a new sighting. `seen_count` stays as stored, `tags`, `source_agent` and `trigger` you omit keep their stored values, and a scope+key with no live memory (none, archived, or expired) is refused with `memory_not_found` instead of being created. Use it when fixing a lesson in place (trimming, re-tagging, rewriting a header); omit it when you are recording the lesson again, which is the next sighting."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": false,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.read",
    "description": "Read one lesson by `key`, or several at once by `refs`. Pass exactly one of those two shapes: `key` (optionally narrowed with `scope`), or `refs` alone — a call carrying both is rejected, and so is one carrying neither. `scope` is optional: omit it and the key is resolved across every scope you can see, preferring the most specific one.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`. OPTIONAL — omit it to search every scope you can see."
        },
        "key": {
          "type": "string",
          "description": "Lesson identifier, unique within the scope. Max 512 characters."
        },
        "refs": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Batch mode: one or more `scope::key` references, fetched in a single call. Cannot be combined with `scope`/`key`. Each entry is parsed by the same reference grammar `memory.write`'s `cited` field uses (`scope::key`, verbatim scope — never lowercased). Silently truncated past 32 entries."
        }
      }
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.list",
    "description": "List lessons, for one scope or across every scope you can see",
    "inputSchema": {
      "type": "object",
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`. OPTIONAL — omit it to search every scope you can see."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Filter to entries carrying ANY of these labels (OR)."
        },
        "key_prefix": {
          "type": "string",
          "description": "Filter to entries whose `key` starts with this prefix, to read a group of related lessons, e.g. `user::influences::sleep-token/drums`. Case-insensitive; every character is literal (no wildcards). 1 to 512 characters. Combines with the other filters."
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 100,
          "default": 50,
          "description": "Maximum entries to return."
        },
        "cursor": {
          "type": "string",
          "description": "Opaque cursor from a previous response's `nextCursor`. Omit to start from the first page. Ignored when `order` is `rank` (ranked mode returns a single bounded page; `hasMore` is always false and `nextCursor` always null)."
        },
        "order": {
          "type": "string",
          "enum": [
            "recency",
            "rank"
          ],
          "default": "recency",
          "description": "recency (default, updated_at desc + cursor pagination) or rank (salience+recency; bounded top-N, no cursor). Note: rank results are MMR-diversified, so they are NOT strictly score-descending — a more diverse lower-scored lesson can precede a higher-scored near-duplicate."
        },
        "kind": {
          "type": "string",
          "enum": [
            "lesson",
            "bus",
            "signal"
          ],
          "description": "Filter to one bucket family: `lesson` (procedural, read every run), `bus` (transient outcome event), or `signal` (durable per-repo filter). Rows written before the taxonomy existed have no kind and are excluded when this is set."
        },
        "host": {
          "type": "string",
          "description": "Filter to the owning skill or agent, e.g. `reviewer`, `aw`, `ci-auto-fix`. Combine with `kind` to read exactly one bucket (\"lessons for host reviewer\")."
        },
        "view": {
          "type": "string",
          "enum": [
            "full",
            "summary"
          ],
          "default": "full",
          "description": "full (default) returns each entry's complete `value`. summary omits `value` and returns `value_bytes` + a 200-character `preview` instead — the cheap discovery read for deciding WHICH lessons to then fetch with `memory.read`."
        },
        "group_by": {
          "type": "string",
          "enum": [
            "sig"
          ],
          "description": "sig returns `{ \"groups\": [{ \"scope\", \"sig\", \"records\", \"seen_count\", \"prs\", \"globs\" }], \"truncated\": boolean }` instead of entries: lessons whose key differs only in its `@<glob>` suffix fold into one group, with `seen_count` summed and `prs` the distinct origin PRs, busiest first. Shows that one class of lesson keeps recurring across sibling packages. Reads at most the 1000 most recently updated lessons (`truncated` says so); `limit`, `cursor`, `order` and `view` are ignored."
        }
      }
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.delete",
    "description": "Soft-archive a lesson (default) or hard-delete it (force: true). Archived lessons are hidden from reads but can be restored.",
    "inputSchema": {
      "type": "object",
      "required": [
        "scope",
        "key"
      ],
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "key": {
          "type": "string",
          "description": "Lesson identifier, unique within the scope. Max 512 characters."
        },
        "force": {
          "type": "boolean",
          "default": false,
          "description": "Hard-delete immediately (unrecoverable). Defaults to false (soft-archive)."
        },
        "org": {
          "type": "string",
          "description": "Org slug to delete under (org-owned delete). Omit for a personal memory. Soft-archive requires a member/admin/owner role; hard-delete (force: true) requires admin/owner — verified server-side."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.search",
    "description": "Full-text search across lessons",
    "inputSchema": {
      "type": "object",
      "properties": {
        "q": {
          "type": "string",
          "description": "Full-text query. Required unless `paths` is given."
        },
        "paths": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Changed repo paths, e.g. the files of a PR. Keeps only lessons whose key ends in `@<glob>` and that glob covers one of the paths (`lib/**` covers `lib/a/b.ts`), and applies that BEFORE `limit`, so a lesson that text relevance would rank sixth is still returned. Ordered most specific first: the glob covering the most paths, then the deepest, then `seen_count`, then `updated_at`. A lesson key with no `@<glob>` never matches. Returns one bounded page: `cursor` is refused with it. At most 1000 paths."
        },
        "per_glob_limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 100,
          "default": 2,
          "description": "With `paths`: the most lessons one glob may contribute, so one busy package cannot take every slot of a cross-package change."
        },
        "scopes": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Scopes to search. Accepts an owner-level wildcard, e.g. `repo::mthines/*` — the only tool that does."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Filter to entries carrying ALL of these labels (AND)."
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 100,
          "default": 20,
          "description": "Maximum entries to return."
        },
        "cursor": {
          "type": "string",
          "description": "Opaque cursor from a previous response's `nextCursor`. Omit to start from the first page."
        }
      }
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.archive",
    "description": "Soft-archive a lesson. Archived lessons are hidden from reads but can be restored via memory.restore.",
    "inputSchema": {
      "type": "object",
      "required": [
        "scope",
        "key"
      ],
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "key": {
          "type": "string",
          "description": "Lesson identifier, unique within the scope. Max 512 characters."
        },
        "org": {
          "type": "string",
          "description": "Org slug whose record to archive. Omit for your own record."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.scopes",
    "description": "List every scope in the store with how many active memories it holds and when it was last written to — the inventory to consult when you do not already know which scope to read. Takes no arguments and is store-wide, NOT limited to any working directory. The other read tools answer questions about lore; this one answers \"what is there?\" — reach for it when you want to NAME a scope, to narrow a list or to decide where a write belongs.",
    "inputSchema": {
      "type": "object",
      "properties": {}
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.quota",
    "description": "How many active memories you hold against your plan's cap, and how many writes are left before memory.write is refused with memory_cap. Takes no arguments. Check it before a bulk write or a migration instead of discovering the cap from a failed write.",
    "inputSchema": {
      "type": "object",
      "properties": {}
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.list_archived",
    "description": "List archived (soft-deleted) lessons, for one scope or across every scope you can see",
    "inputSchema": {
      "type": "object",
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`. OPTIONAL — omit it to search every scope you can see."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Filter to entries carrying ANY of these labels (OR)."
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 100,
          "default": 50,
          "description": "Maximum entries to return."
        }
      }
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.restore",
    "description": "Restore an archived lesson back to active",
    "inputSchema": {
      "type": "object",
      "required": [
        "scope",
        "key"
      ],
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "key": {
          "type": "string",
          "description": "Lesson identifier, unique within the scope. Max 512 characters."
        },
        "org": {
          "type": "string",
          "description": "Org slug whose record to restore. Omit for your own record."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.purge",
    "description": "Permanently delete archived lessons older than retention_days (default 30). Unrecoverable.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "retention_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 365,
          "default": 30,
          "description": "Only purge archived lessons older than this many days."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.purge_expired",
    "description": "Permanently delete all TTL-expired memories for the current user. Unrecoverable.",
    "inputSchema": {
      "type": "object",
      "properties": {}
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "org.create",
    "description": "Create a new organization. You become its owner automatically. The slug must be globally unique and lowercase.",
    "inputSchema": {
      "type": "object",
      "required": [
        "slug",
        "name"
      ],
      "properties": {
        "slug": {
          "type": "string",
          "description": "Unique lowercase org identifier, e.g. \"my-team\""
        },
        "name": {
          "type": "string",
          "description": "Human-readable display name"
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false
    }
  },
  {
    "name": "org.list",
    "description": "List all organizations you are a member of, with your role in each.",
    "inputSchema": {
      "type": "object",
      "properties": {}
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "org.rename",
    "description": "Rename an organization's display name. Requires admin or owner role.",
    "inputSchema": {
      "type": "object",
      "required": [
        "slug",
        "name"
      ],
      "properties": {
        "slug": {
          "type": "string",
          "description": "The org slug to update"
        },
        "name": {
          "type": "string",
          "description": "New display name"
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "org.delete",
    "description": "Delete an organization. Requires owner role. Soft-deletes the org — all org lore is immediately hidden from reads. Unrecoverable via MCP.",
    "inputSchema": {
      "type": "object",
      "required": [
        "slug"
      ],
      "properties": {
        "slug": {
          "type": "string",
          "description": "The org slug to delete"
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "policy.list",
    "description": "List every retention policy you own",
    "inputSchema": {
      "type": "object",
      "properties": {}
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "policy.create",
    "description": "Create a scoped retention policy that auto-archives (never hard-deletes) matching lessons",
    "inputSchema": {
      "type": "object",
      "required": [
        "scope",
        "name"
      ],
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "name": {
          "type": "string",
          "description": "Human-readable name for the policy."
        },
        "mode": {
          "type": "string",
          "enum": [
            "review",
            "auto"
          ],
          "default": "review",
          "description": "`review` — surfaced for a human to run manually. `auto` — swept nightly, if enabled."
        },
        "enabled": {
          "type": "boolean",
          "default": false,
          "description": "Whether `auto` mode is active. Always starts false, even when mode is `auto`."
        },
        "min_age_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match only lessons at least this many days old."
        },
        "unseen_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count). A never-opened lesson is measured from its creation date, so it matches only once it is itself this old."
        },
        "max_seen_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons that have recurred at most this many times."
        },
        "max_read_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned."
        },
        "max_opened_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means \"nothing ever chose this\" rather than \"this lesson happens to live in a narrow scope\". Backfilled over the whole recorded history, so it carries no cutover caveat."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons carrying these labels — combined by `tags_mode`."
        },
        "tags_mode": {
          "type": "string",
          "enum": [
            "any",
            "all",
            "none"
          ],
          "default": "any",
          "description": "\"any\" (carries at least one), \"all\" (carries every one), or \"none\" (carries none)."
        },
        "source_agent": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose writing agent is one of these (or, with mode \"nin\", none of these) — e.g. \"claude\", \"aw\"."
        },
        "source_agent_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the source_agent filter combines."
        },
        "trigger": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose write trigger is one of these (or, with mode \"nin\", none of these) — e.g. \"stuck-loop\", \"pr-webhook\"."
        },
        "trigger_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the trigger filter combines."
        },
        "kind": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose kind is one of these (or, with mode \"nin\", none of these) — e.g. \"lesson\", \"bus\", \"signal\"."
        },
        "kind_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the kind filter combines."
        },
        "host": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose owning host is one of these (or, with mode \"nin\", none of these) — e.g. \"reviewer\", \"aw\"."
        },
        "host_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the host filter combines."
        },
        "origin_repo": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin repository is one of these (or, with mode \"nin\", none of these) — e.g. \"owner/repo\"."
        },
        "origin_repo_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_repo filter combines."
        },
        "origin_branch": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin branch is one of these (or, with mode \"nin\", none of these) — e.g. \"main\", \"feat/x\"."
        },
        "origin_branch_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_branch filter combines."
        },
        "origin_pr": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons from one of these pull-request numbers, as digit strings — e.g. \"482\"."
        },
        "origin_pr_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_pr filter combines."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false
    }
  },
  {
    "name": "policy.update",
    "description": "Update a retention policy. Every field but id is optional",
    "inputSchema": {
      "type": "object",
      "required": [
        "id"
      ],
      "properties": {
        "id": {
          "type": "string",
          "description": "The policy id to update."
        },
        "name": {
          "type": "string",
          "description": "New name for the policy."
        },
        "mode": {
          "type": "string",
          "enum": [
            "review",
            "auto"
          ],
          "description": "`review` — surfaced for a human to run manually. `auto` — swept nightly, if enabled."
        },
        "enabled": {
          "type": "boolean",
          "description": "Whether `auto` mode is active."
        },
        "min_age_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match only lessons at least this many days old. Omit to leave unchanged; pass explicit null to clear."
        },
        "unseen_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count); a never-opened lesson is measured from its creation date. Omit to leave unchanged; pass explicit null to clear."
        },
        "max_seen_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons that have recurred at most this many times. Omit to leave unchanged; pass explicit null to clear."
        },
        "max_read_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned. Omit to leave unchanged; pass explicit null to clear."
        },
        "max_opened_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means \"nothing ever chose this\" rather than \"this lesson happens to live in a narrow scope\". Backfilled over the whole recorded history, so it carries no cutover caveat. Omit to leave unchanged; pass explicit null to clear."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons carrying these labels — combined by `tags_mode`. Omit to leave unchanged; pass explicit null to clear."
        },
        "tags_mode": {
          "type": "string",
          "enum": [
            "any",
            "all",
            "none"
          ],
          "default": "any",
          "description": "\"any\" (carries at least one), \"all\" (carries every one), or \"none\" (carries none). Omit to leave unchanged; pass explicit null to clear."
        },
        "source_agent": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose writing agent is one of these (or, with mode \"nin\", none of these) — e.g. \"claude\", \"aw\". Omit to leave unchanged; pass explicit null to clear."
        },
        "source_agent_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the source_agent filter combines. Omit to leave unchanged; pass explicit null to clear."
        },
        "trigger": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose write trigger is one of these (or, with mode \"nin\", none of these) — e.g. \"stuck-loop\", \"pr-webhook\". Omit to leave unchanged; pass explicit null to clear."
        },
        "trigger_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the trigger filter combines. Omit to leave unchanged; pass explicit null to clear."
        },
        "kind": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose kind is one of these (or, with mode \"nin\", none of these) — e.g. \"lesson\", \"bus\", \"signal\". Omit to leave unchanged; pass explicit null to clear."
        },
        "kind_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the kind filter combines. Omit to leave unchanged; pass explicit null to clear."
        },
        "host": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose owning host is one of these (or, with mode \"nin\", none of these) — e.g. \"reviewer\", \"aw\". Omit to leave unchanged; pass explicit null to clear."
        },
        "host_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the host filter combines. Omit to leave unchanged; pass explicit null to clear."
        },
        "origin_repo": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin repository is one of these (or, with mode \"nin\", none of these) — e.g. \"owner/repo\". Omit to leave unchanged; pass explicit null to clear."
        },
        "origin_repo_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_repo filter combines. Omit to leave unchanged; pass explicit null to clear."
        },
        "origin_branch": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin branch is one of these (or, with mode \"nin\", none of these) — e.g. \"main\", \"feat/x\". Omit to leave unchanged; pass explicit null to clear."
        },
        "origin_branch_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_branch filter combines. Omit to leave unchanged; pass explicit null to clear."
        },
        "origin_pr": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons from one of these pull-request numbers, as digit strings — e.g. \"482\". Omit to leave unchanged; pass explicit null to clear."
        },
        "origin_pr_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_pr filter combines. Omit to leave unchanged; pass explicit null to clear."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "policy.delete",
    "description": "Delete a retention policy. Deletes the rule only — never touches the lessons it matched",
    "inputSchema": {
      "type": "object",
      "required": [
        "id"
      ],
      "properties": {
        "id": {
          "type": "string",
          "description": "The policy id to delete."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": true,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "groom.preview",
    "description": "Preview the lessons a saved policy or an inline condition set would archive, without changing anything",
    "inputSchema": {
      "type": "object",
      "properties": {
        "policy_id": {
          "type": "string",
          "description": "Preview an existing saved policy. Mutually exclusive with `scope`/conditions."
        },
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "min_age_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match only lessons at least this many days old."
        },
        "unseen_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count). A never-opened lesson is measured from its creation date, so it matches only once it is itself this old."
        },
        "max_seen_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons that have recurred at most this many times."
        },
        "max_read_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned."
        },
        "max_opened_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means \"nothing ever chose this\" rather than \"this lesson happens to live in a narrow scope\". Backfilled over the whole recorded history, so it carries no cutover caveat."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons carrying these labels — combined by `tags_mode`."
        },
        "tags_mode": {
          "type": "string",
          "enum": [
            "any",
            "all",
            "none"
          ],
          "default": "any",
          "description": "\"any\" (carries at least one), \"all\" (carries every one), or \"none\" (carries none)."
        },
        "source_agent": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose writing agent is one of these (or, with mode \"nin\", none of these) — e.g. \"claude\", \"aw\"."
        },
        "source_agent_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the source_agent filter combines."
        },
        "trigger": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose write trigger is one of these (or, with mode \"nin\", none of these) — e.g. \"stuck-loop\", \"pr-webhook\"."
        },
        "trigger_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the trigger filter combines."
        },
        "kind": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose kind is one of these (or, with mode \"nin\", none of these) — e.g. \"lesson\", \"bus\", \"signal\"."
        },
        "kind_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the kind filter combines."
        },
        "host": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose owning host is one of these (or, with mode \"nin\", none of these) — e.g. \"reviewer\", \"aw\"."
        },
        "host_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the host filter combines."
        },
        "origin_repo": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin repository is one of these (or, with mode \"nin\", none of these) — e.g. \"owner/repo\"."
        },
        "origin_repo_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_repo filter combines."
        },
        "origin_branch": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin branch is one of these (or, with mode \"nin\", none of these) — e.g. \"main\", \"feat/x\"."
        },
        "origin_branch_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_branch filter combines."
        },
        "origin_pr": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons from one of these pull-request numbers, as digit strings — e.g. \"482\"."
        },
        "origin_pr_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_pr filter combines."
        }
      }
    },
    "annotations": {
      "readOnlyHint": true,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "groom.run",
    "description": "Archive every lesson a saved policy or an inline condition set matches. Soft-archive only — never hard-deletes",
    "inputSchema": {
      "type": "object",
      "properties": {
        "policy_id": {
          "type": "string",
          "description": "Run an existing saved policy. Mutually exclusive with `scope`/conditions."
        },
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "min_age_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match only lessons at least this many days old."
        },
        "unseen_days": {
          "type": "integer",
          "minimum": 1,
          "maximum": 3650,
          "description": "Match lessons not individually opened via MCP or the CLI for at least this many days (a bulk list/search result or a dashboard view does not count). A never-opened lesson is measured from its creation date, so it matches only once it is itself this old."
        },
        "max_seen_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons that have recurred at most this many times."
        },
        "max_read_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons READ at most this many times — the counter that says whether a lesson was ever actually used, unlike `max_seen_count` which counts WRITES. Counts EVERY read, a bulk `memory.list`/`memory.search` appearance included (unlike `unseen_days`, which only counts targeted opens). Reads have only been counted since the counter shipped, so a long-lived lesson can show a low count it never earned."
        },
        "max_opened_count": {
          "type": "integer",
          "minimum": 0,
          "maximum": 100000,
          "description": "Match only lessons an agent DELIBERATELY fetched at most this many times — the count behind `last_opened_at`. Unlike `max_read_count` a bulk `memory.list`/`memory.search` ride-along does NOT count, so `0` means \"nothing ever chose this\" rather than \"this lesson happens to live in a narrow scope\". Backfilled over the whole recorded history, so it carries no cutover caveat."
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons carrying these labels — combined by `tags_mode`."
        },
        "tags_mode": {
          "type": "string",
          "enum": [
            "any",
            "all",
            "none"
          ],
          "default": "any",
          "description": "\"any\" (carries at least one), \"all\" (carries every one), or \"none\" (carries none)."
        },
        "source_agent": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose writing agent is one of these (or, with mode \"nin\", none of these) — e.g. \"claude\", \"aw\"."
        },
        "source_agent_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the source_agent filter combines."
        },
        "trigger": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose write trigger is one of these (or, with mode \"nin\", none of these) — e.g. \"stuck-loop\", \"pr-webhook\"."
        },
        "trigger_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the trigger filter combines."
        },
        "kind": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose kind is one of these (or, with mode \"nin\", none of these) — e.g. \"lesson\", \"bus\", \"signal\"."
        },
        "kind_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the kind filter combines."
        },
        "host": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose owning host is one of these (or, with mode \"nin\", none of these) — e.g. \"reviewer\", \"aw\"."
        },
        "host_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the host filter combines."
        },
        "origin_repo": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin repository is one of these (or, with mode \"nin\", none of these) — e.g. \"owner/repo\"."
        },
        "origin_repo_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_repo filter combines."
        },
        "origin_branch": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons whose origin branch is one of these (or, with mode \"nin\", none of these) — e.g. \"main\", \"feat/x\"."
        },
        "origin_branch_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_branch filter combines."
        },
        "origin_pr": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Match lessons from one of these pull-request numbers, as digit strings — e.g. \"482\"."
        },
        "origin_pr_mode": {
          "type": "string",
          "enum": [
            "in",
            "nin"
          ],
          "default": "in",
          "description": "How the origin_pr filter combines."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  },
  {
    "name": "memory.protect",
    "description": "Mark or unmark a lesson as protected — excluded from every grooming candidate set regardless of policy",
    "inputSchema": {
      "type": "object",
      "required": [
        "scope",
        "key",
        "protected"
      ],
      "properties": {
        "scope": {
          "type": "string",
          "description": "Canonical scope string, e.g. `repo::mthines/lorekit`."
        },
        "key": {
          "type": "string",
          "description": "Lesson identifier, unique within the scope. Max 512 characters."
        },
        "protected": {
          "type": "boolean",
          "description": "true to protect, false to unprotect."
        }
      }
    },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false
    }
  }
];

/** CLI command name -> the catalog op it invokes. */
export const CLI_BINDINGS = {
  "write": "memory.write",
  "show": "memory.read",
  "list": "memory.list",
  "delete": "memory.delete",
  "search": "memory.search",
  "archive": "memory.archive",
  "scopes": "memory.scopes",
  "quota": "memory.quota",
  "restore": "memory.restore",
  "purge": "memory.purge",
  "purge-expired": "memory.purge_expired",
  "policy": "policy.list",
  "groom": "groom.preview",
  "protect": "memory.protect"
};

/** CLI alias -> canonical command name. */
export const CLI_ALIASES = {
  "ls": "list",
  "rm": "delete",
  "grep": "search"
};

/**
 * Op -> why it has NO CLI command. A declared exemption, so absence from the
 * CLI is a reviewable decision rather than an oversight.
 */
export const CLI_EXEMPT = {
  "memory.list_archived": "surfaced as a flag on an existing command — `lorekit list --archived` — not a command of its own",
  "org.create": "org management reaches the CLI via the local stdio MCP server (`lorekit mcp`), not a `lorekit` subcommand",
  "org.list": "org management reaches the CLI via the local stdio MCP server (`lorekit mcp`), not a `lorekit` subcommand",
  "org.rename": "org management reaches the CLI via the local stdio MCP server (`lorekit mcp`), not a `lorekit` subcommand",
  "org.delete": "org management reaches the CLI via the local stdio MCP server (`lorekit mcp`), not a `lorekit` subcommand",
  "policy.create": "an action of the `lorekit policy` command",
  "policy.update": "an action of the `lorekit policy` command",
  "policy.delete": "an action of the `lorekit policy` command",
  "groom.run": "the `--run` mode of `lorekit groom` (`groom.preview` claims the `groom` binding)"
};

/** Op -> why the local stdio MCP server does not dispatch it. */
export const LOCAL_MCP_EXEMPT = {
  "memory.quota": "server-side plan and memory cap; the offline store has no limit",
  "memory.list_archived": "reachable through memory.list's archived filter on the offline store",
  "memory.purge": "account-wide sweep against server-side state; the offline store has no equivalent",
  "memory.purge_expired": "account-wide sweep against server-side state; the offline store has no equivalent",
  "policy.list": "server-side retention_policies table; the offline store has no equivalent",
  "policy.create": "server-side retention_policies table; the offline store has no equivalent",
  "policy.update": "server-side retention_policies table; the offline store has no equivalent",
  "policy.delete": "server-side retention_policies table; the offline store has no equivalent",
  "groom.preview": "server-side candidate query against retention_policies + memories; the offline store has no equivalent",
  "groom.run": "server-side candidate query against retention_policies + memories; the offline store has no equivalent",
  "memory.protect": "the offline store has no protected column in v1"
};

/**
 * Default retention window for `memory.purge`, in days.
 *
 * Derived rather than restated: this value appears in the tool description the
 * server advertises, in the CLI's help text, and in the CLI's client-side
 * validation. Three hand-written copies of one number is three chances for the
 * help to promise a default the server does not apply.
 */
export const PURGE_RETENTION_DAYS_DEFAULT = 30;
