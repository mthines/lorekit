# Organizations & shared lore

By default every memory is **personal** — visible only to the user (or token)
that wrote it. **Organizations** let a team share one authoritative set of
lessons: an org owns the rows, and every member reads and writes the same
shared lore.

This is **org-first**, not copy-on-share. There is a single shared row owned by
the org — not a personal copy fanned out to each member — so an update is seen
by everyone immediately and nothing drifts out of sync.

> **Audience:** dashboard users setting up sharing, and operators enabling
> invite emails. For the agent-facing tool parameters (`org` on `memory.write` /
> `memory.delete`), see [mcp-tools.md](./mcp-tools.md). For the data model and
> the tenant-visibility invariant, see [architecture.md](./architecture.md#organizations).

---

## Roles & capabilities

Every membership has one role. Capabilities are cumulative and enforced
server-side (a single SQL source of truth, `lorekit_org_can`) — the dashboard UI
only ever mirrors them.

| Role | Read shared lore | Write / archive / restore | Hard-delete lore | Manage members & invites | Rename / delete org |
|------|:---:|:---:|:---:|:---:|:---:|
| **viewer** | ✅ | — | — | — | — |
| **member** | ✅ | ✅ | — | — | — |
| **admin** | ✅ | ✅ | ✅ | ✅ | — |
| **owner** | ✅ | ✅ | ✅ | ✅ | ✅ |

Two invariants hold regardless of role:

- An admin may act only on `member`/`viewer` targets — never on an `owner` or
  another `admin`.
- The **last remaining owner** can never be removed, demoted, or leave.
  Ownership is **non-transferable** in v1 (invites can't grant `owner`).

---

## Set up sharing (dashboard)

Everything lives at **Settings → Organization**.

1. **Create an organization.** Give it a name (`Acme Team`) and a URL-safe slug
   (`acme-team`). You become its **owner**.
2. **Invite teammates.** Enter a GitHub handle *or* an email address and pick a
   role. Owner/admin only.
   - An **email** invite also sends a notification email (if email is
     configured — see [below](#invite-emails)).
   - A **handle** invite is in-app only (there's no address to email).
3. **They accept.** The invitee sees a **pending-invite banner** on their
   Lore Explorer the next time they sign in, plus a badge on the Organization nav
   item. Accepting adds them to the org; declining clears it.
4. **Manage.** From the same page an owner/admin can change a member's role,
   remove a member, revoke a pending invite, or (owner) rename/delete the org.
   Any member can **leave**.

### A note on how invites are secured

An invite is a *notification*, not access. When someone accepts, the new
membership row is bound to **their own verified identity** (`auth.uid()`), and
the invited email or handle is only a match target. Email invites match the
email in the signed Supabase Auth session. Handle invites match the login from
the recipient's linked GitHub account, not their editable profile. Those same
checks apply when listing personal invites, opening their details, or declining.

---

## Seeing what's shared

- **Ownership badges.** In the Explorer, an org-owned lesson shows an
  **ownership badge** next to its scope badge; personal lessons show none.
- **Ownership filter.** The Explorer has an **All · Personal · {org}** filter so
  you can narrow the list to your personal lore or a specific org's.
- **Author & audience.** A lesson's detail panel shows its owning org, who last
  updated it (`@handle`), and how many members can see it.

## Writing org-owned lore

Agents write org-owned memories by passing the org slug on `memory.write` (the
`org` parameter — see [mcp-tools.md](./mcp-tools.md#memorywrite)). Ownership is
**authorization-derived on the server**: the write is accepted only if the
writer is a write-capable member of that org; it is never trusted from the
caller. The same applies to `memory.delete`.

### Scope → org binding (auto-routing)

Instead of naming the org on every write, an org **admin** can **bind a scope**
(e.g. a repo) to the org. Then any write under that scope with no explicit `org`
is routed to the org automatically:

- A **write-capable member** writing under a bound scope → the memory is
  org-owned, no `org` parameter needed.
- A **non-member** (or a viewer) writing under a bound scope → the memory is
  saved to **their personal lore** (never rejected), and `memory.write` returns
  a `notice` explaining it's saved personal because they aren't a write-member,
  and to ask an admin to add them. Never silent, never a hard failure — except
  from a token limited to selected orgs (`orgs_only`), which may not write
  personal memories: that write is refused (`key_personal_denied`) instead.
- An **explicit `org`** parameter always takes precedence over the binding.
- **`personal: true`** (CLI `--personal`) saves that one record to your personal
  lore. It cannot be combined with `org`.
- Every write answers with `org`: where the record landed, `null` for personal.

**Keeping some records personal.** A binding can list up to 20 prefixes, each a
**personal key prefix** such as `user::`. A write without `org` whose key
starts with one stays in the writer's personal lore. So do `expected_version`
checks, edits, archive, delete and restore without `org` on such a key: they
act on your personal record and, for members of that org, never on any org's
record with the same key. Pass `org` to reach that one (`memory.restore` takes
`org` too, and the dashboard passes it). A write with `personal: true` is
remembered for your user, scope and key in `memory_personal_keys`, apart from
the record: the same holds without passing the flag again, also after the
record is archived, expired or purged. A write kept personal by a prefix is
remembered the same way, so removing a prefix only affects keys not written
yet. Force-deleting your record by scope and key forgets the choice, unless an
org of yours holds the same key: then the choice stays, so a repeated call
cannot reach the org's record. A token limited to selected orgs is refused on
these keys, because it may not write personal memories. Records already in the
org stay where they are.

Binding is server-side truth (an `org_scope_bindings` row), not the advisory
`.lorekit/config.json`. Authorization to *create* a binding requires an
admin/owner role (`manage_scopes`).

**Wildcard bindings.** A binding can also be a **wildcard prefix** — a scope
pattern ending in a trailing `*` directly after a `/` or a `::`, e.g.
`repo::dash0hq/*` (every repo under the `dash0hq` owner) or
`branch::dash0hq/dash0::*` (every branch of that one repo). This reuses the
SAME wildcard grammar an API token's scope allowlist already accepts — one
wildcard authority, never two — so binding a whole owner no longer means
maintaining one row per repo by hand.

The unique index is still per literal PATTERN STRING (the same pattern cannot
be bound to two different orgs — that still raises `scope_bound_elsewhere`),
but an exact scope and a wildcard that also covers it, or two wildcards of
different depth, may coexist — even bound to different orgs. When more than
one binding matches a write's scope, resolution is **most-specific-wins**:

1. An **exact** binding always beats **any** wildcard.
2. Among matching wildcards, the **longer literal prefix** wins (more
   specific): `repo::dash0hq/dash0::*` beats `repo::dash0hq/*` for a write
   under `repo::dash0hq/dash0::feat/x`.
3. Resolution is deterministic — the same scope always resolves to the same
   winning binding.

Everything else about routing is unchanged: the winner still needs the writer
to be a write-capable member of ITS org to actually route there (otherwise the
personal fallback applies, still reporting the winning org's slug in
`notice`), and an explicit `org` parameter still bypasses binding resolution
entirely.

**Settings → Shared scopes** (admin/owner): the dashboard lists the org's bound
scopes and lets you add or remove them. To bind a new scope, enter the scope
string (e.g. `repo::owner/name`) — or a wildcard (e.g. `repo::owner/*`) — and
click **Bind scope**. **Keep keys personal** under a scope edits its personal key
prefixes. To remove a binding, click **Unbind** and confirm. The
Explorer's per-scope "shared with {org}" badge is a planned fast-follow.

---

## Deleting an organization (and getting it back)

Deletion is **recoverable by design**. Deleting an org does **not** immediately
destroy anything:

1. **Delete = soft-delete.** The org and its shared lore disappear from every
   member's view immediately, but the data is retained and **recoverable for 30
   days** (`ORG_DELETE_RETENTION_DAYS`). The dashboard requires you to **type the
   org's name** to confirm, and offers an **"Export lore"** JSON download first.
2. **Purge = permanent.** A separate owner-only operation
   (`lorekit_org_purge`) performs the real, irreversible delete, cascading the
   org's memberships, invites, and shared memories away. This is the explicit
   permanent-delete path; there is no automated purge job yet, so the 30-day
   window is the intended retention period.

Under the hood, a soft-deleted org vanishes from all reads through a single
change to the tenant-visibility predicate — see
[architecture.md](./architecture.md#organizations).

---

## Invite emails

When you invite someone **by email**, LoreKit sends a transactional notification
email (via [Resend](https://resend.com)) that deep-links to the dashboard, where
they sign in with GitHub and accept. There's no magic-link token — the email is
just a nudge to the in-app flow.

Email is **optional and off until configured**. With no API key set, invites
still work exactly as before (in-app only), and the send simply no-ops — it can
never break the invite itself.

**To enable it** (operators), set two env vars in the web app (Vercel):

| Variable | Purpose |
|----------|---------|
| `RESEND_API_KEY` | Your Resend API key. Unset → no emails, invites stay in-app. |
| `RESEND_FROM` | Verified sending address, e.g. `LoreKit <invites@lorekit.io>`. |

You must **verify a sending domain in Resend** first. See
[deployment.md](./deployment.md) for the full env-var list. The send is
instrumented — a `lorekit.invite.email.send` span with an
`outcome` attribute (`sent` / `skipped_no_recipient` / `skipped_no_api_key` /
`error`) makes a failed or skipped send observable
([otel.md](./otel.md#invite-email-span)).
