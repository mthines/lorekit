# Technical Reference

> **New here?** The in-product onboarding at [lorekit.io/overview](https://lorekit.io/overview) walks you through connecting your first agent step by step. This file is a technical reference for CLI operations and environment variables.

---

## Environment variables

### Supabase

| Variable | Where | Description |
|----------|-------|-------------|
| `SUPABASE_URL` | Server + Edge Function secrets | `https://<ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | Server + Edge Function secrets | Publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | Edge Function secrets **and** Vercel server env (see below) | Never expose to browser |
| `SUPABASE_PROJECT_REF` | `.env.local` | Subdomain of your Supabase URL — used by `pnpm nx db:push` |

### Vercel (web dashboard)

| Variable | Description |
|----------|-------------|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Publishable key |
| `NEXT_PUBLIC_SUPABASE_PROJECT_REF` | Project ref (for CORS pattern) |
| `SUPABASE_SERVICE_ROLE_KEY` | **Server-only** (no `NEXT_PUBLIC_` prefix, never bundled into the browser). Required by the privileged server routes/actions: account deletion (`DELETE /api/user/delete` → `auth.admin.deleteUser`) and GitHub App installation linking. Set it in **every** Vercel environment — Production, Preview *and* Development — or those routes answer `503 supabase_admin_not_configured` |
| `NEXT_PUBLIC_APP_URL` | Canonical dashboard origin, e.g. `https://lorekit.io` |
| `NEXT_PUBLIC_DASH0_OTLP_ENDPOINT` | Dash0 OTLP HTTP endpoint |
| `NEXT_PUBLIC_DASH0_AUTH_TOKEN` | Ingesting-only Dash0 token (public — visible in bundle) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Dash0 OTLP endpoint (server-side) |
| `OTEL_EXPORTER_OTLP_HEADERS` | `Authorization=Bearer <token>` |
| `RESEND_API_KEY` | Optional. Resend API key for org invite emails. Unset → invites are in-app only |
| `RESEND_FROM` | Optional. Verified sending address, e.g. `LoreKit <invites@lorekit.io>` (defaults to this) |

> Org invite emails are optional. With no `RESEND_API_KEY`, an invite just
> appears in the invitee's dashboard on next sign-in (no email). To send
> emails, verify a sending domain in Resend, then set `RESEND_API_KEY` +
> `RESEND_FROM` here.

### Supabase Edge Function secrets

```bash
supabase secrets set \
  SUPABASE_URL=https://<ref>.supabase.co \
  SUPABASE_ANON_KEY=<publishable-key> \
  SUPABASE_SERVICE_ROLE_KEY=<service-role-key> \
  OTEL_EXPORTER_OTLP_ENDPOINT=https://ingress.europe-west4.gcp.dash0-dev.com \
  OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <dash0-token>" \
  VERCEL_ENV=production \
  LOREKIT_APP_URL=https://lorekit.io \
  --project-ref pqokxlhvnosogizsjztg
```

> `LOREKIT_APP_URL` is the dashboard origin the MCP server points users to in
> cap/rate-limit messages. Optional — defaults to `https://lorekit.io`.

> `LOREKIT_RECORD_READS` is an operator kill switch. `off` stops every
> read-counter write (`read_count`, `last_read_at`, …) — the steady disk-IO
> writer — while counters simply stop moving. Optional; unset restores
> counting. Apply it with
> `supabase secrets set LOREKIT_RECORD_READS=off --project-ref <ref>` (and
> `supabase secrets unset LOREKIT_RECORD_READS` to restore it).

> `GITHUB_WEBHOOK_SECRET` is not set here — webhook secrets are per-repository
> now, registered by the operator (see docs/install.md, step 10; stored in
> `webhook_secrets`, matched by `repository.full_name`). The env
> var is only a legacy fallback for deployments that pre-date per-repo
> secrets; set it only if you need that compatibility path.

---

## CLI commands

### One-time setup

```bash
# 1. Link Supabase project
supabase link --project-ref pqokxlhvnosogizsjztg

# 2. Apply migrations + deploy functions
pnpm nx deploy supabase
```

### Supabase NX targets

```bash
pnpm nx deploy supabase     # typecheck + test → db push + fn:deploy (full pipeline)
pnpm nx db:push supabase    # push pending migrations
pnpm nx fn:deploy supabase  # deploy mcp + health Edge Functions
pnpm nx db:types supabase   # generate TypeScript types from DB
pnpm nx health supabase     # curl /health + jq
pnpm nx start supabase      # start local Supabase for dev
pnpm nx fn:dev supabase     # run Edge Functions locally
pnpm nx db:reset supabase   # reset local DB (dev only)
```

### NX dev & CI

```bash
pnpm nx run-many -t typecheck,test,lint --all    # full CI gate (CI only — see below)
pnpm nx affected -t typecheck,test,lint          # sandbox-safe equivalent
pnpm nx typecheck web                            # web app
pnpm nx serve web                                # Next.js dev server
pnpm nx test mcp-core                            # needs supabase start
```

> **Agents / cloud sandboxes: do not run `run-many … --all`.** The whole-repo
> fan-out saturates a container's CPU/memory allowance and the session freezes or
> stalls instead of failing cleanly. Use `nx affected` or name the projects
> explicitly. See
> [CLAUDE.md](./CLAUDE.md#never-run-whole-repo-nx-fan-outs-in-a-cloud-sandbox).

---

## Vercel project settings

| Setting | Value |
|---------|-------|
| Root Directory | `packages/web` |
| Build Command | `cd ../.. && pnpm nx build web --configuration=production` |
| Output Directory | `.next` |
| Install Command | `cd ../.. && pnpm install` |

> Vercel Git auto-deploy is **off entirely** (`packages/web/vercel.json` →
> `git.deploymentEnabled = false`), so Vercel deploys nothing on a Git push —
> the `deploy.yml` pipeline promotes the dashboard to production in lockstep
> with the API, and `ci.yml`'s `web-preview` job deploys PR previews, gated on
> the `web_preview` path filter (`scripts/ci/web-preview-filter.mjs`) so a PR with
> no dashboard change spends no quota. See
> [docs/deployment.md](./docs/deployment.md).

---

## GitHub Actions CI secrets

| Secret | Description |
|--------|-------------|
| `SUPABASE_PROJECT_REF` | Your project ref |
| `SUPABASE_ACCESS_TOKEN` | From [supabase.com/dashboard/account/tokens](https://supabase.com/dashboard/account/tokens) |
| `VERCEL_TOKEN` | Vercel access token (Account Settings → Tokens) — lets `deploy.yml` build + promote the web dashboard, and `ci.yml`'s `web-preview` job deploy PR previews |
| `VERCEL_ORG_ID` | From `.vercel/project.json` after `vercel link` (or Vercel project settings) |
| `VERCEL_PROJECT_ID` | From `.vercel/project.json` after `vercel link` |
| `LOREKIT_TELEMETRY_TOKEN` | Dash0 ingest-only token — the smoke/CI jobs pass it so their edge telemetry exports (tagged `deployment.environment.name=test`); also injected into the CLI tarball at publish by `release.yml`. Fork PRs without it skip telemetry gracefully. |

Optional repo **variables** (Settings → Secrets and variables → Actions →
Variables):

| Variable | Description |
|----------|-------------|
| `VERCEL_SCOPE` | Your Vercel **team slug** for `vercel promote`/`rollback`. Defaults to `mads-thines-projects` — **a fork must set its own**, or the production promote 403s ([Vercel bug #11712](https://github.com/vercel/vercel/issues/11712)). |
| `WEB_PROD_URL` | Production dashboard origin the prod smoke curls. Defaults to `https://lorekit.io`. |

---

## Supabase Auth configuration

1. **GitHub OAuth** — Auth → Providers → GitHub → Enable → paste Client ID + Secret
   - GitHub OAuth callback URL: `https://<ref>.supabase.co/auth/v1/callback`
2. **Redirect URLs** — Auth → URL Configuration:
   - Site URL: `https://lorekit.io`
   - Redirect URL: `https://lorekit.io/api/auth/callback`
