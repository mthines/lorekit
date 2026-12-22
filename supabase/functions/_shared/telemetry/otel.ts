/**
 * LoreKit — reusable OTel helper for Supabase Edge Functions (Deno)
 *
 * Design mirrors the YouStory `_shared/telemetry/` pattern:
 *  - No SDK — just OTLP/JSON via fetch()
 *  - ExportBatch: collects spans request-scoped, flushes fire-and-forget
 *    after the response via EdgeRuntime.waitUntil (guarantees export before
 *    the Deno isolate shuts down)
 *  - Span: child spans, W3C traceparent, bounded `error.type`
 *  - Span.log(): log records linked to the span, carried in the same batch
 *    and posted to /v1/logs by the same flush (no extra secret, same resource)
 *  - createTracedClient(): wraps @supabase/supabase-js so every .from()
 *    chain gets an automatic CLIENT span named `SELECT memories` (the
 *    `db.query.summary`) with the parameterised statement in `db.query.text`
 *    — filter values never reach the name or the statement, and URLs are
 *    redacted from a failure's error.message (see span-semconv.ts)
 *  - traceRequest(): root entry point — extracts incoming traceparent,
 *    builds the root span, flushes the batch
 *
 * Required secrets:
 *   OTEL_EXPORTER_OTLP_ENDPOINT   e.g. https://ingress.us-east-1.aws.dash0.com
 *   OTEL_EXPORTER_OTLP_HEADERS    e.g. Authorization=Bearer <token>
 *
 * VCS secrets (set via deploy-functions step in deploy.yml):
 *   VCS_REPOSITORY_URL_FULL       e.g. https://github.com/mthines/lorekit
 *   VCS_REF_HEAD_NAME             e.g. main
 *   VCS_REF_HEAD_REVISION         e.g. <git SHA>
 *   VCS_REPOSITORY_NAME           e.g. mthines/lorekit
 */

import type { Database } from '../db/database.types.ts';
import type { DbClient } from '../db/db-client.ts';
import { formatTraceparent, parseTraceparent } from './trace-context.ts';
import { attributeIoTime, type IoInterval } from './io-ledger.ts';
import { measureResponseBody } from './response-size.ts';
import { cacheValidationOf } from '../api/conditional-get.ts';
import {
  conditionSql,
  errorTypeFrom,
  errorTypeOf,
  postgrestLogicToSql,
  querySummary,
  redactUrls,
  renderStatement,
  resolveServerAddress,
  textSearchSql,
  type DbOperation,
} from './span-semconv.ts';
import { translateDbError } from '../api/errors.ts';
import { DB_TIMEOUT_ERROR_TYPE, isDbTimeoutError } from '../db/db-deadline.ts';

/** PostgREST error shape returned by @supabase/supabase-js. */
type PostgrestError = { message: string; details?: string | null; hint?: string | null; code?: string };

/** Typed PostgREST response wrapper. */
type PostgrestResponse<T> = {
  data: T | null;
  error: PostgrestError | null;
  count?: number | null;
  /** HTTP status; `0` when the request never got a response (postgrest-js resolves a failed fetch, it does not reject). */
  status?: number;
};

// ── Supabase Edge Runtime global ──────────────────────────────────────────────
declare global {
  // deno-lint-ignore no-var
  // eslint-disable-next-line no-var -- `declare global` ambient vars require `var`, not let/const
  var EdgeRuntime: { waitUntil?: (p: Promise<unknown>) => void } | undefined;
}

// ── Config ────────────────────────────────────────────────────────────────────

/**
 * Resolve the Dash0 OTLP endpoint and headers, or `null` when export is not
 * configured (local development). Exported so the metric exporter
 * (`otlp-metrics.ts`) resolves its destination and dataset routing through the
 * SAME rules as the span exporter — including the `Dash0-Dataset` precedence
 * below, which is easy to get subtly wrong in a second copy.
 */
export function getOtlpConfig(): { endpoint: string; headers: Record<string, string> } | null {
  const endpoint = Deno.env.get('OTEL_EXPORTER_OTLP_ENDPOINT');
  if (!endpoint) return null;

  const raw = Deno.env.get('OTEL_EXPORTER_OTLP_HEADERS') ?? '';
  const headers: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx > 0) headers[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  // Dataset routing, highest precedence first: an explicit `Dash0-Dataset`
  // already parsed from OTEL_EXPORTER_OTLP_HEADERS wins and is never clobbered;
  // otherwise DASH0_DATASET; otherwise `default`, so edge telemetry lands
  // alongside every other LoreKit component. HTTP header names are
  // case-insensitive, so match any casing the caller used rather than only the
  // canonical spelling — otherwise a second, conflicting header would be added.
  const hasDataset = Object.keys(headers).some((k) => k.toLowerCase() === 'dash0-dataset');
  if (!hasDataset) {
    headers['Dash0-Dataset'] = Deno.env.get('DASH0_DATASET') || 'default';
  }

  return { endpoint: endpoint.replace(/\/+$/, ''), headers };
}

// ── VCS resource attributes ───────────────────────────────────────────────────
/**
 * Resolve VCS identity from environment variables injected at deploy time.
 *
 * Priority per attribute:
 *   1. `VCS_*` Supabase secrets — set by the deploy workflow step
 *      "Set VCS resource attributes" (mirrors the yourstory-ai pattern).
 *   2. Native GitHub Actions env vars — picked up automatically when running
 *      `deno test` inside a CI runner.
 *
 * Attributes with no value are omitted so the OTLP payload never carries
 * empty strings for VCS fields. Local development emits no vcs.* attributes
 * (correct — Deno Edge Function isolates have no git access).
 *
 * @see https://opentelemetry.io/docs/specs/semconv/registry/attributes/vcs/
 */
function getVcsResourceAttributes(): Record<string, string> {
  const repositoryUrlFull =
    Deno.env.get('VCS_REPOSITORY_URL_FULL') ?? buildGitHubRepoUrl(Deno.env.get('GITHUB_REPOSITORY'));

  const refHeadName =
    Deno.env.get('VCS_REF_HEAD_NAME') ?? Deno.env.get('GITHUB_REF_NAME');

  const refHeadRevision =
    Deno.env.get('VCS_REF_HEAD_REVISION') ?? Deno.env.get('GITHUB_SHA');

  const repositoryName =
    Deno.env.get('VCS_REPOSITORY_NAME') ?? Deno.env.get('GITHUB_REPOSITORY');

  const attrs: Record<string, string> = {};
  if (repositoryUrlFull) attrs['vcs.repository.url.full'] = repositoryUrlFull;
  if (refHeadName) {
    attrs['vcs.ref.head.name'] = refHeadName;
    // Only emit type when ref name is present; Edge Functions always deploy
    // from a branch, never a tag.
    attrs['vcs.ref.head.type'] = 'branch';
  }
  if (refHeadRevision) attrs['vcs.ref.head.revision'] = refHeadRevision;
  if (repositoryName) attrs['vcs.repository.name'] = repositoryName;

  return attrs;
}

/** Build the canonical GitHub HTTPS URL from a `GITHUB_REPOSITORY` value. */
function buildGitHubRepoUrl(repository: string | undefined): string | undefined {
  if (!repository) return undefined;
  return `https://github.com/${repository}`;
}

// ── Trace context (W3C traceparent) ──────────────────────────────────────────

interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  /**
   * The inbound W3C `sampled` flag (or `true` for a locally-originated root).
   *
   * IMPORTANT: this flag is RECORDED and PROPAGATED, never ACTED ON. LoreKit
   * exports every span (AlwaysOn) and defers sampling to the Dash0 pipeline —
   * see "Key decisions" in the root CLAUDE.md. Do not turn this into an
   * export gate.
   */
  sampled: boolean;
}

// OTLP `Span.kind` values. Root request spans are SERVER, outgoing DB calls
// are CLIENT; anything else stays INTERNAL. Without these no APM can draw
// service-to-service edges.
export const SPAN_KIND_INTERNAL = 1;
export const SPAN_KIND_SERVER = 2;
export const SPAN_KIND_CLIENT = 3;

function randHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Resolve the trace context for an incoming request. A spec-invalid
 * `traceparent` (wrong shape, non-hex, all-zero ids, version `ff`, …) is
 * rejected by `parseTraceparent` and falls back to a NEW root trace rather
 * than producing a corrupt, unlinkable span.
 */
function extractTraceContext(req: Request): TraceContext {
  const parsed = parseTraceparent(req.headers.get('traceparent'));
  if (parsed) {
    return {
      traceId: parsed.traceId,
      spanId: randHex(8),
      parentSpanId: parsed.parentSpanId,
      sampled: parsed.sampled,
    };
  }
  // Locally-originated trace: preserve today's AlwaysOn behaviour.
  return { traceId: randHex(16), spanId: randHex(8), sampled: true };
}

// ── OTLP export batch ─────────────────────────────────────────────────────────
// Spans are collected during the request and flushed after the response is sent.
// EdgeRuntime.waitUntil ensures the export completes before the isolate dies.

interface SpanPayload {
  ctx: TraceContext;
  name: string;
  kind: number;
  startMs: number;
  endMs: number;
  attributes: Record<string, string | number | boolean>;
  status: 'ok' | 'error';
  statusMessage?: string;
}

/**
 * Encode a scalar as an OTLP `AnyValue`. Shared with the metric exporter so
 * span attributes and metric datapoint attributes encode identically —
 * notably the integer/double split, which decides whether Dash0 reads a value
 * as a whole number or a float.
 */
export function toOtlpValue(v: string | number | boolean) {
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  return { stringValue: String(v) };
}

/**
 * Resolve deployment environment for the `deployment.environment.name` resource
 * attribute.
 *
 * Priority:
 *   1. `DEPLOYMENT_ENVIRONMENT` — an explicit override. This is the single,
 *      env-driven path every LoreKit component honours so a correlated-trace
 *      run can stamp `test` uniformly (see `scripts/telemetry/emit-correlated-trace.mts`)
 *      and any deployment can name its environment directly.
 *   2. `VERCEL_ENV` — mapped to production / preview / development.
 *   3. (absent) → 'local'.
 *
 * Set either as a Supabase secret. The override wins so it can pin the value
 * regardless of the ambient Vercel signal.
 */
function resolveDeploymentEnv(): string {
  const override = Deno.env.get('DEPLOYMENT_ENVIRONMENT');
  if (override) return override;
  const env = Deno.env.get('VERCEL_ENV');
  if (env === 'production') return 'production';
  if (env === 'preview') return 'preview';
  if (env === 'development') return 'development';
  return 'local';
}

/**
 * The one logical service name every Supabase Edge Function reports.
 *
 * Every Supabase Edge Function is ONE logical service: `api`. The individual
 * functions (memories, orgs, openapi, mcp, health, profiling) are operations on
 * it, not separate services — they share a deployment, a database and a
 * lifecycle, and splitting them would fragment the service map for no
 * analytical gain.
 *
 * This is a build-time constant on purpose. It used to be a per-function
 * `SERVICE_NAME` Supabase secret, which could not work: Supabase secrets are
 * project-wide, not per-function, so a single value could never name five
 * functions. Functions that went unconfigured silently fell back to a shared
 * name anyway. The env var is still honoured as an escape hatch, but nothing
 * needs to set it.
 *
 * Distinguish functions and operations with `faas.name` and the span name
 * (`lorekit.memories`, `lorekit.mcp`, …), both set by `traceRequest`.
 */
export function resolveServiceName(): string {
  return Deno.env.get('SERVICE_NAME') ?? 'api';
}

/**
 * The OTLP `resource.attributes` array every signal this file exports carries.
 *
 * Shared by the trace payload and the metric payload (`otlp-metrics.ts`) so the
 * two cannot describe the same isolate differently. A second copy of this list
 * is how a metric ends up on a resource Dash0 treats as a DIFFERENT service
 * from the spans beside it — the signals stop correlating and nothing errors.
 */
export function buildResourceAttributes(
  opts: { environmentOverride?: string } = {},
): Array<{ key: string; value: { stringValue: string } }> {
  // Build vcs.* resource attributes once per payload (they are constant for
  // the lifetime of the isolate — resolved from Supabase secrets at startup).
  const vcsAttrs = getVcsResourceAttributes();

  const serviceVersion = Deno.env.get('VCS_REF_HEAD_REVISION') ?? Deno.env.get('GITHUB_SHA') ?? 'unknown';

  return [
    { key: 'service.name', value: { stringValue: resolveServiceName() } },
    { key: 'service.namespace', value: { stringValue: 'lorekit' } },
    { key: 'service.version', value: { stringValue: serviceVersion } },
    // A caller-supplied override (a smoke run's `test`) wins over the isolate's
    // ambient environment, so synthetic traffic against a production deployment
    // still reports `test`. Validated to the allowlist before it reaches here.
    { key: 'deployment.environment.name', value: { stringValue: opts.environmentOverride ?? resolveDeploymentEnv() } },
    ...Object.entries(vcsAttrs).map(([key, value]) => ({
      key,
      value: { stringValue: value },
    })),
  ];
}

export function buildOtlpPayload(
  spans: SpanPayload[],
  opts: { environmentOverride?: string } = {},
): unknown {
  const serviceName = resolveServiceName();
  const resourceAttributes = buildResourceAttributes(opts);

  return {
    resourceSpans: [{
      resource: { attributes: resourceAttributes },
      scopeSpans: [{
        scope: { name: `lorekit-${serviceName}`, version: '1.0.0' },
        spans: spans.map((s) => ({
          traceId: s.ctx.traceId,
          spanId: s.ctx.spanId,
          ...(s.ctx.parentSpanId ? { parentSpanId: s.ctx.parentSpanId } : {}),
          name: s.name,
          kind: s.kind,
          // W3C sampled bit, recorded for downstream consumers. Export itself
          // stays AlwaysOn — sampling is deferred to the Dash0 pipeline, so
          // never turn this into a drop condition.
          flags: s.ctx.sampled ? 1 : 0,
          startTimeUnixNano: String(s.startMs * 1_000_000),
          endTimeUnixNano: String(s.endMs * 1_000_000),
          attributes: Object.entries(s.attributes).map(([key, value]) => ({ key, value: toOtlpValue(value) })),
          status: {
            code: s.status === 'error' ? 2 : 1,
            ...(s.statusMessage ? { message: s.statusMessage } : {}),
          },
        })),
      }],
    }],
  };
}

// ── OTLP log records ──────────────────────────────────────────────────────────
// Recorded on a span with `Span.log()`, carried in the same request-scoped
// batch, and posted to `/v1/logs` by the same flush as the spans — so a log
// record shares the spans' resource, their environment override and their
// EdgeRuntime.waitUntil keep-alive, and links to the span that wrote it.

export type LogSeverity = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

/** OTLP `SeverityNumber` for each level (the first number of each range). */
const SEVERITY_NUMBER: Record<LogSeverity, number> = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17 };

interface LogPayload {
  ctx: TraceContext;
  timeMs: number;
  severity: LogSeverity;
  body: string;
  attributes: Record<string, string | number | boolean>;
}

/**
 * Encode log records as an OTLP/JSON `resourceLogs` payload on the SAME
 * resource as the spans (`buildResourceAttributes`), so Dash0 files a log
 * record under the service and deployment its span belongs to.
 */
export function buildOtlpLogsPayload(
  records: LogPayload[],
  opts: { environmentOverride?: string } = {},
): unknown {
  return {
    resourceLogs: [{
      resource: { attributes: buildResourceAttributes(opts) },
      scopeLogs: [{
        scope: { name: `lorekit-${resolveServiceName()}`, version: '1.0.0' },
        logRecords: records.map((l) => ({
          timeUnixNano: String(l.timeMs * 1_000_000),
          observedTimeUnixNano: String(l.timeMs * 1_000_000),
          severityNumber: SEVERITY_NUMBER[l.severity],
          severityText: l.severity,
          body: { stringValue: l.body },
          attributes: Object.entries(l.attributes).map(([key, value]) => ({ key, value: toOtlpValue(value) })),
          traceId: l.ctx.traceId,
          spanId: l.ctx.spanId,
          flags: l.ctx.sampled ? 1 : 0,
        })),
      }],
    }],
  };
}

export class ExportBatch {
  private spans: SpanPayload[] = [];
  /** Log records written during this request; posted and cleared by `post()`. */
  private logs: LogPayload[] = [];
  /**
   * Optional per-request `deployment.environment.name` override (a smoke run's
   * `test`). Set by `traceRequest` from a validated header; applied at flush so
   * a request against a production deployment can still report synthetic env.
   */
  environmentOverride?: string;

  /**
   * Wall-clock intervals of the outbound (CLIENT) calls made during this
   * request, for the self-time attribution `traceRequest` stamps on the root
   * span. Request-scoped, exactly like the span list: a batch IS one request,
   * so a background task's `detachedChild` batch keeps its own ledger and its
   * I/O never lands on the request that spawned it.
   *
   * Deliberately NOT drained by `flush()`. The spans are drained because they
   * have been posted and re-posting would duplicate them; the ledger is read
   * once by `traceRequest` BEFORE the flush and is never exported on its own.
   */
  private ioIntervals: IoInterval[] = [];

  add(span: SpanPayload): void { this.spans.push(span); }

  /** Queue one log record. Called by `Span.log()`. */
  addLog(record: LogPayload): void { this.logs.push(record); }

  /** Record one outbound call's interval. Called by `Span.end()` on CLIENT spans. */
  recordIo(interval: IoInterval): void { this.ioIntervals.push(interval); }

  /** The outbound-call intervals recorded so far. */
  get io(): readonly IoInterval[] { return this.ioIntervals; }

  /**
   * Remove and return the collected spans. Used by the offline correlated-trace
   * harness to hand the real, edge-built spans to `buildOtlpPayload` without
   * going through the fire-and-forget `flush()` (which reads Deno secrets and
   * posts). Not used on the request path.
   */
  drain(): SpanPayload[] {
    const spans = this.spans;
    this.spans = [];
    return spans;
  }

  /**
   * Build and POST the collected spans and log records; `null` when there is
   * nothing to send.
   *
   * Split out of `flush()` so the same body serves both the fire-and-forget
   * request-path flush and the awaitable `flushAsync()` — two copies of the
   * payload build would be two places for the environment override to drift.
   * Spans and logs go out as two concurrent requests, one per OTLP signal path.
   */
  private post(): Promise<void> | null {
    if (this.spans.length === 0 && this.logs.length === 0) return null;
    const cfg = getOtlpConfig();
    if (!cfg) return null;

    const opts = { environmentOverride: this.environmentOverride };
    const send = (path: string, payload: unknown): Promise<void> =>
      fetch(`${cfg.endpoint}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...cfg.headers },
        body: JSON.stringify(payload),
      }).then(() => { /* discard the response */ }, () => { /* swallow */ });

    const requests: Promise<void>[] = [];
    if (this.spans.length > 0) {
      requests.push(send('/v1/traces', buildOtlpPayload([...this.spans], opts)));
      this.spans = [];
    }
    if (this.logs.length > 0) {
      requests.push(send('/v1/logs', buildOtlpLogsPayload([...this.logs], opts)));
      this.logs = [];
    }
    return Promise.all(requests).then(() => { /* both settled */ });
  }

  /** Fire-and-forget flush — use EdgeRuntime.waitUntil when available. */
  flush(): void {
    const p = this.post();
    if (!p) return;

    if (typeof globalThis.EdgeRuntime?.waitUntil === 'function') {
      globalThis.EdgeRuntime.waitUntil(p);
    } else {
      void p;
    }
  }

  /**
   * Flush and RESOLVE once the export request has settled.
   *
   * `flush()` is right on the request path: the isolate is held open by the
   * runtime's own `waitUntil`. A BACKGROUND task has no such keep-alive to
   * inherit — it IS the keep-alive — so it must be able to await its own
   * export, or the isolate can be torn down with the POST in flight and the
   * spans are lost exactly as if they had never been recorded.
   */
  async flushAsync(): Promise<void> {
    await (this.post() ?? Promise.resolve());
  }
}

// ── Span ──────────────────────────────────────────────────────────────────────

export class Span {
  private startMs = Date.now();
  private attributes: Record<string, string | number | boolean> = {};
  private status: 'ok' | 'error' = 'ok';
  private statusMessage?: string;
  readonly ctx: TraceContext;

  constructor(
    private name: string,
    ctx: TraceContext,
    private batch: ExportBatch,
    /** OTLP span kind — SERVER for the root request span, CLIENT for DB calls. */
    private kind: number = SPAN_KIND_INTERNAL,
  ) {
    this.ctx = ctx;
  }

  /**
   * Create a child span sharing the same trace ID. Children inherit the
   * parent's `sampled` flag; `kind` defaults to INTERNAL.
   */
  child(
    childName: string,
    initialAttrs: Record<string, string | number | boolean> = {},
    kind: number = SPAN_KIND_INTERNAL,
  ): Span {
    const childCtx: TraceContext = {
      traceId: this.ctx.traceId,
      spanId: randHex(8),
      parentSpanId: this.ctx.spanId,
      sampled: this.ctx.sampled,
    };
    const s = new Span(childName, childCtx, this.batch, kind);
    if (Object.keys(initialAttrs).length) s.setAttributes(initialAttrs);
    return s;
  }

  /**
   * A child span that exports on its OWN batch, for work that OUTLIVES the
   * response.
   *
   * `traceRequest` ends the root span and calls `batch.flush()` in a `finally`,
   * and `flush()` DRAINS the batch. A task backgrounded with
   * `EdgeRuntime.waitUntil` resolves after that, so every span it records
   * through `child()` — and every attribute it sets on the root span — lands in
   * a batch that has already been posted and will never be posted again. The
   * symptom is silent: the enqueue is visible and the outcome is not.
   *
   * The returned `flush` is the background task's own export and it MUST be
   * awaited when the task finishes (see `ExportBatch.flushAsync`). In-request
   * work keeps using `child()` so the whole trace still exports as one batch.
   */
  detachedChild(
    childName: string,
    initialAttrs: Record<string, string | number | boolean> = {},
    kind: number = SPAN_KIND_INTERNAL,
  ): { span: Span; flush: () => Promise<void> } {
    const batch = new ExportBatch();
    batch.environmentOverride = this.batch.environmentOverride;
    const childCtx: TraceContext = {
      traceId: this.ctx.traceId,
      spanId: randHex(8),
      parentSpanId: this.ctx.spanId,
      sampled: this.ctx.sampled,
    };
    const s = new Span(childName, childCtx, batch, kind);
    if (Object.keys(initialAttrs).length) s.setAttributes(initialAttrs);
    return { span: s, flush: () => batch.flushAsync() };
  }

  setAttributes(attrs: Record<string, string | number | boolean>): this {
    Object.assign(this.attributes, attrs);
    return this;
  }

  /**
   * Mark the span ERROR (a server-side fault).
   *
   * `type` becomes `error.type` — the bounded grouping key the OTel
   * conventions pair with a failure, so "how many requests failed, by class"
   * is a `sum by (error_type)` rather than a regex over the free-text
   * `error.message`. Omit it and it is derived from the message's
   * `ClassName: …` prefix (`errorTypeFrom`), which every call site already
   * writes; a message without one records `_OTHER`, never the message.
   */
  error(message: string, type?: string): this {
    // Every span, not only DB spans: a handler or root span that records a
    // failed request's message would otherwise carry its URL — and the filter
    // values in its query string. Coerced, because callers pass `e.name` and
    // the like, which can be undefined; a throw here would break the request.
    const text = redactUrls(String(message ?? ''));
    this.status = 'error';
    this.statusMessage = text;
    this.attributes['error.message'] = text;
    this.attributes['error.type'] = type || errorTypeFrom(text);
    return this;
  }

  /**
   * Record a client-caused problem (bad input, missing auth, wrong scope, etc.)
   * WITHOUT marking the span status as ERROR. The service handled the request
   * correctly — the fault lies with the caller.
   *
   * Use this instead of `.error()` whenever the response would be a 4xx or an
   * in-band JSON-RPC error caused by the caller's input (e.g. invalid scope,
   * invalid JSON body, insufficient token permissions). Per the OTel semantic
   * conventions, server spans should only carry status=ERROR for server-side
   * faults, not for client errors.
   */
  clientError(message: string, type?: string): this {
    const text = redactUrls(String(message ?? ''));
    this.attributes['error.message'] = text;
    // Same bounded key as `error()`, so client errors are countable by class
    // (`UserInputError`, `MethodNotFound`, `missing_token`) without the span
    // status changing — the request was still handled correctly.
    this.attributes['error.type'] = type || errorTypeFrom(text);
    return this;
  }

  /**
   * Set `error.type` only when nothing more specific has been recorded.
   * Used for the HTTP-status fallback on a 5xx response, which must never
   * overwrite the class a handler already named.
   */
  setErrorTypeIfAbsent(type: string): this {
    if (!('error.type' in this.attributes)) this.attributes['error.type'] = type;
    return this;
  }

  /**
   * Record a log record linked to this span (its trace and span ids), exported
   * with the request's batch on flush. Use it where a `console.*` line would
   * otherwise be the only trace of what happened — console output never
   * reaches Dash0.
   *
   * The message is URL-redacted like `error()`'s, because the same failure text
   * lands here; attributes follow the span-attribute rules (bounded values, no
   * credentials, no user-supplied strings).
   *
   * Like a span, a record written after its batch flushed is never exported:
   * background work that outlives the response logs on a `detachedChild()`.
   */
  log(
    severity: LogSeverity,
    message: string,
    attributes: Record<string, string | number | boolean> = {},
  ): this {
    this.batch.addLog({
      ctx: this.ctx,
      timeMs: Date.now(),
      severity,
      body: redactUrls(String(message ?? '')),
      attributes,
    });
    return this;
  }

  /** Wall-clock ms since this span started. */
  get elapsedMs(): number {
    return Date.now() - this.startMs;
  }

  /** End the span and add it to the batch. */
  end(): void {
    const endMs = Date.now();
    this.batch.add({
      ctx: this.ctx,
      name: this.name,
      kind: this.kind,
      startMs: this.startMs,
      endMs,
      attributes: this.attributes,
      status: this.status,
      statusMessage: this.statusMessage,
    });
    // Every CLIENT span IS an outbound call — that is what the kind means — so
    // the ledger is fed here rather than at each call site. A new traced
    // client, or a hand-rolled `child(..., SPAN_KIND_CLIENT)` around a `fetch`
    // to the embedding provider, is attributed without touching this file;
    // that is the whole reason the hook lives on `kind` and not in
    // `TracedQuery`.
    if (this.kind === SPAN_KIND_CLIENT) {
      this.batch.recordIo({ startMs: this.startMs, endMs });
    }
  }
}

// ── traceRequest — root entry point ──────────────────────────────────────────

/**
 * Derive the `faas.name` attribute from a root span's operation name.
 *
 * Operation names are `lorekit.<function>` (`lorekit.memories`,
 * `lorekit.mcp`, `lorekit.webhook.github`, …). We take the segment after the
 * `lorekit.` prefix, so `lorekit.webhook.github` reports `webhook.github` —
 * the sub-operation is kept because it is a genuinely distinct entry point.
 * A name without the prefix is passed through unchanged.
 */
function faasNameFrom(operationName: string): string {
  return operationName.startsWith('lorekit.') ? operationName.slice('lorekit.'.length) : operationName;
}

/**
 * Values the `X-LoreKit-Deployment-Environment` request header is allowed to set
 * `deployment.environment.name` to. Restricted to SYNTHETIC values on purpose:
 * LoreKit's own smoke suites send `test` (the CLI forwards
 * `DEPLOYMENT_ENVIRONMENT`, the REST/MCP smoke specs send it directly), and the
 * CLI release probe's control arm sends `test-baseline`, so their server spans
 * filter apart from real traffic in Dash0. A caller can therefore only mark its own traffic as
 * synthetic — never relabel itself as `production`/`preview` — so the header can
 * hide a caller's own spans from an env=production view but can never forge a
 * different real environment. It changes only an observability tag: no auth,
 * tenancy, limit, or behaviour depends on it.
 */
const HEADER_ENV_ALLOWLIST = new Set(['test', 'test-baseline']);

/**
 * Resolve a caller-supplied `deployment.environment.name` override from the
 * `X-LoreKit-Deployment-Environment` header, or `undefined` when absent or not
 * in the allowlist. Unlike a resource attribute the isolate fixes at boot, this
 * is applied per request batch (each request flushes its own ExportBatch), which
 * is what lets a smoke request against a production deployment report `test`.
 *
 * Exported so a signal that does NOT travel on the span batch can honour the
 * same header through the same allowlist — today the `profiling` function's
 * metric export. A second reading of that header would be a second place for
 * the allowlist to drift, and the whole point of the allowlist is that a caller
 * can only ever mark itself synthetic.
 */
export function resolveEnvironmentOverride(req: Request): string | undefined {
  const raw = req.headers.get('x-lorekit-deployment-environment');
  if (!raw) return undefined;
  const t = raw.trim().toLowerCase();
  return HEADER_ENV_ALLOWLIST.has(t) ? t : undefined;
}

/**
 * Return a Response carrying the server span's `traceparent`, so a browser or
 * CLI can correlate its request with the server-side trace.
 *
 * A Response's headers can be immutable (anything produced by `fetch()` or
 * `Response.redirect()`), so we never mutate in place — we copy the headers and
 * rebuild the Response, preserving status, statusText and body. Bodiless
 * statuses (204/304) are safe: such a Response always has `body === null`, and
 * `new Response(null, { status })` is legal for them.
 *
 * The header is only readable cross-origin because `api/cors.ts` emits
 * `Access-Control-Expose-Headers: traceparent`.
 */
function withTraceparent<T extends Response>(response: T, ctx: TraceContext, body: BodyInit | null): T {
  const headers = new Headers(response.headers);
  headers.set('traceparent', formatTraceparent(ctx.traceId, ctx.spanId, ctx.sampled));
  // `body`, not `response.body`: measuring the response already consumed it, and
  // `measureResponseBody` hands back the bytes to send in its place.
  const correlated = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  // The generic exists only so callers keep their Response subtype; no
  // subtype is used in this repo, and a plain Response is behaviourally
  // identical for every caller.
  return correlated as T;
}

/**
 * Wrap the entire request handler in a root span. Extracts incoming
 * W3C traceparent so browser→server spans are linked. Flushes the batch
 * after the response is built.
 *
 * @example
 * ```ts
 * Deno.serve(async (req) => {
 *   return await traceRequest(req, 'lorekit.mcp', async (span) => {
 *     // span is the root SERVER span
 *     const tracedDb = createTracedClient(db, span);
 *     return await handleMcp(req, auth, tracedDb, span);
 *   });
 * });
 * ```
 *
 * `http.route` is NOT set here: only the caller knows which route matched.
 * `createRouter` stamps it on this span once a route matches, and each
 * single-route function sets it at the top of its callback.
 *
 * NOTE: it renames the Dash0 operation. With `http.route` present Dash0 names
 * the operation `{method} {route}` (`POST /mcp`, `GET /memories/:id`) instead
 * of by `faas.name` (`mcp`, `memories`) — observed on this change's own CI
 * smoke trace. Alerts and panels that must address a whole function filter on
 * `faas_name`, which is stable across both namings; `dash0_operation_name` is
 * now per endpoint. A request that matches no route keeps the `faas.name`
 * operation.
 */
export async function traceRequest<T extends Response>(
  req: Request,
  operationName: string,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const batch = new ExportBatch();
  // A smoke/test run may ask (via header) to report `deployment.environment.name
  // = test` so its spans filter apart from real traffic; applied to this
  // request's whole span batch at flush.
  batch.environmentOverride = resolveEnvironmentOverride(req);
  const ctx = extractTraceContext(req);
  const span = new Span(operationName, ctx, batch, SPAN_KIND_SERVER);

  span.setAttributes({
    'http.request.method': req.method,
    'url.path': new URL(req.url).pathname,
    // Every edge function reports service.name = 'api', so this is what tells
    // them apart. Derived from the operation name ('lorekit.memories' →
    // 'memories') so a new function gets it for free and cannot forget to.
    'faas.name': faasNameFrom(operationName),
  });

  let response: T;
  try {
    response = await fn(span);
    span.setAttributes({ 'http.response.status_code': response.status });
    // OTel HTTP server conventions: a 5xx with no more specific cause records
    // the status code as `error.type`. A handler that already named the class
    // (`span.error('Unhandled: …', errorTypeOf(e))`) keeps it.
    if (response.status >= 500) span.setErrorTypeIfAbsent(String(response.status));
    // A conditional GET names its outcome on the root span: `not_modified` for a
    // 304, `modified` for a 200 that answered a validator and issued its own ETag
    // (a route with no ETag ignores If-None-Match). Absent otherwise, so
    // the series counts exactly the requests that revalidated — the ones whose
    // `http.response.body.size` is the egress a 304 saved.
    const validation = cacheValidationOf(req.method, response.status, req.headers.get('If-None-Match'), response.headers.has('ETag'));
    if (validation) span.setAttributes({ 'lorekit.cache.validation': validation });
    // Egress, per request: lets Dash0 sum bytes by `auth.token_id` / `http.route`.
    // Omitted (not 0) for a streamed response that was not measured.
    const measured = await measureResponseBody(response);
    if (measured.bytes !== null) span.setAttributes({ 'http.response.body.size': measured.bytes });
    return withTraceparent(response, ctx, measured.body);
  } catch (err) {
    span.error(`${(err as Error).name}: ${(err as Error).message}`, errorTypeOf(err));
    throw err;
  } finally {
    // Stamped BEFORE end() — attributes set after a span is added to the batch
    // are never exported. Runs on the error path too: a request that failed
    // slowly is precisely when the split between waiting and working matters.
    stampIoAttribution(span, batch);
    span.end();
    batch.flush(); // fire-and-forget after response
  }
}

/**
 * Attribute the root span's duration to outbound waiting vs our own code — the
 * closest thing to a profile a managed Deno isolate can produce.
 *
 * See `io-ledger.ts` for why this exists and why the intervals are merged
 * rather than summed. The three attributes are NUMERIC measures, not
 * dimensions, so they add no cardinality to any aggregation over the span —
 * which is what makes it safe to stamp them on every single request rather than
 * on a sampled subset.
 */
function stampIoAttribution(span: Span, batch: ExportBatch): void {
  const { waitMs, selfMs, calls } = attributeIoTime(span.elapsedMs, batch.io);
  span.setAttributes({
    // Time inside this request during which at least one outbound call was in
    // flight. Concurrent calls count once.
    'lorekit.io.wait_ms': waitMs,
    // How many outbound calls were made. Summed, not merged — this is what
    // tells an N+1 (many short calls) apart from one slow query.
    'lorekit.io.calls': calls,
    // The residue: request duration no child span accounts for. Scope
    // expansion, payload building, JSON, runtime overhead.
    'lorekit.self_time_ms': selfMs,
  });
}

// ── createTracedClient — automatic DB spans ───────────────────────────────────

/**
 * True for a Postgrest/Postgres error the app layer treats as a well-known,
 * caller-addressable outcome rather than a server-side fault.
 *
 * Two sources feed this:
 *  - `translateDbError` already maps a closed set of SQLSTATEs (`LK001`
 *    memory cap, `LK002` org permission denial, `23505` conflict) to a
 *    specific 4xx/429 `RestError` — a non-null result means some handler
 *    will surface this to the caller as an intentional response, not a 500.
 *  - `unknown_org` (Postgres `P0001`, raised by `memory_delete` /
 *    `memory_write`) has no `translateDbError` entry (see the callers'
 *    docblocks) but is equally caller-addressable — a slug that does not
 *    resolve, mapped to a 404 at the call site.
 *
 * Kept in `otel.ts` rather than folded into `translateDbError` itself: the
 * latter's return value is an HTTP mapping construct callers use to build a
 * `Response`, while this is a tracing-only classification consulted before
 * any handler has run — conflating the two would make `translateDbError`
 * responsible for a concern (span status) none of its callers asked it for.
 */
function isExpectedDbError(error: { code?: string; message?: string }): boolean {
  // A deadline expiry maps to a 504 via `translateDbError`, but it is a
  // server-side fault (the database stalled), never a caller-addressable outcome.
  if (isDbTimeoutError(error)) return false;
  if (translateDbError(error)) return true;
  return typeof error.message === 'string' && error.message.includes('unknown_org');
}

type Op = DbOperation;

interface QueryState {
  table: string;
  op: Op;
  columns: string;
  /**
   * WHERE fragments with `?` placeholders — NEVER the filter values. Built by
   * `span-semconv.ts` and numbered `$1…$n` by `renderStatement`. See that
   * module's header for why values must stay out of span names and
   * `db.query.text`.
   */
  filters: string[];
  orderBy?: string;
  lim?: number;
  /** `server.address` for the DB span, resolved once per traced client. */
  serverAddress?: string;
  /**
   * A mutation's `.select(...)` — the RETURNING list. Kept apart from
   * `columns` so `UPDATE … .select('id,scope,key')` renders as
   * `SET archived_at = $1 … RETURNING id,scope,key`, not as a SET list of the
   * returned columns (which the CI smoke trace showed it doing).
   */
  returning?: string;
  /**
   * The postgrest builder being accumulated. Deliberately untyped, because the
   * real type CHANGES ALONG THE CHAIN and no single annotation describes it:
   * `.from()` yields a `PostgrestQueryBuilder` (select / insert / update /
   * delete), and `.select()` yields a `PostgrestFilterBuilder` (eq / gt / in /
   * order / limit …). The two share almost no methods.
   *
   * This was `ReturnType<SupabaseClient['from']>`, i.e. the FIRST of those two,
   * which made every filter call below a type error — `Property 'eq' does not
   * exist on type 'PostgrestQueryBuilder'` and so on, 34 of them. Nothing
   * noticed because no typechecker had ever run over this tree; `overlaps()`
   * below already carried an `as any` for a narrower instance of the same
   * problem.
   *
   * `TracedQuery` exists precisely to erase this distinction — it presents one
   * flat fluent surface and records SQL text as it goes — so the honest
   * annotation is the permissive one, with the method signatures on
   * `TracedQuery` serving as the contract callers actually see.
   */
  // deno-lint-ignore no-explicit-any -- see above: the builder's type changes along the chain
  qb: any;
}

/** The parameterised `db.query.text` for a query — placeholders, never values. */
function buildSql(s: QueryState): string {
  return renderStatement({
    op: s.op,
    table: s.table,
    columns: s.columns,
    filters: s.filters,
    orderBy: s.orderBy,
    hasLimit: s.lim !== undefined,
    returning: s.returning,
  });
}

/** Read an env var without throwing where `Deno` (or env permission) is absent. */
function readEnv(name: string): string | undefined {
  try {
    return typeof Deno === 'undefined' ? undefined : Deno.env.get(name);
  } catch {
    return undefined;
  }
}

/**
 * Fluent traced query builder — mirrors the Supabase query builder API
 * but wraps execution in a CLIENT child span named by `db.query.summary`
 * (`SELECT memories`, `CALL memory_write`) with the parameterised statement in
 * `db.query.text`.
 */
/**
 * A query narrowed to at most one row by `.single()` / `.maybeSingle()`.
 *
 * Deliberately exposes ONLY awaiting: postgrest accepts no further filters
 * after a single-row modifier, so a fluent surface here would advertise calls
 * that cannot work.
 *
 * A type ALIAS rather than an empty `interface … extends PromiseLike<…>`,
 * which `no-empty-interface` / `no-empty-object-type` reject — correctly, since
 * the two forms are equivalent here and the alias says "this is exactly a
 * thenable" without pretending to declare a new shape.
 */
export type TracedSingleQuery<T> = PromiseLike<PostgrestResponse<T>>;

/**
 * The result of a traced `.rpc()` call.
 *
 * An RPC resolves to the FUNCTION'S RETURN VALUE, which is a scalar for
 * `lorekit_org_create` (uuid) and `purge_expired_memories` (count) and a set for
 * `lorekit_member_org_ids`. `TracedQuery.then` resolves to
 * `PostgrestResponse<T[]>` — correct for a table select, wrong for every scalar
 * RPC, which is why three call sites carried a `data as number` / `data as
 * string` cast that could not typecheck once rows were real.
 *
 * `T` is therefore the WHOLE result, not a row: pass `number` for a counter,
 * `string` for an id, and leave the default for a set-returning function.
 */
export interface TracedRpcQuery<T> extends PromiseLike<PostgrestResponse<T>> {
  /**
   * Narrow a set-returning RPC to its first row.
   *
   * Unwraps the element type, so the default `Record<string, unknown>[]` gives
   * one `Record<string, unknown>` — not the array again, which is what a plain
   * `TracedSingleQuery<T>` here would have meant.
   */
  single(): TracedSingleQuery<T extends readonly (infer E)[] ? E : T>;
}

export class TracedQuery<T = Record<string, unknown>> {
  constructor(private state: QueryState, private parent: Span) {}

  // ── column selection ──────────────────────────────────────────────────────
  select(cols = '*', opts?: { head?: boolean; count?: 'exact' | 'planned' | 'estimated' }): this {
    // On a mutation, `.select()` is the RETURNING list, not the column list.
    if (this.state.op === 'SELECT') this.state.columns = cols;
    else this.state.returning = cols;
    this.state.qb = this.state.qb.select(cols, opts);
    return this;
  }

  // ── filters ───────────────────────────────────────────────────────────────
  //
  // Each filter records a fragment with a PLACEHOLDER for its value — the
  // value itself goes to postgrest only. `conditionSql` returns null solely
  // for an operator it does not know; every operator below is known, so the
  // `?? '?'` is a redaction backstop, not a path that runs.
  private where(col: string, op: string, val: unknown, negate = false): void {
    this.state.filters.push(conditionSql(col, op, val, negate) ?? '?');
  }
  eq(col: string, val: unknown): this   { this.where(col, 'eq', val);  this.state.qb = this.state.qb.eq(col, val); return this; }
  neq(col: string, val: unknown): this  { this.where(col, 'neq', val); this.state.qb = this.state.qb.neq(col, val); return this; }
  gt(col: string, val: unknown): this   { this.where(col, 'gt', val);  this.state.qb = this.state.qb.gt(col, val); return this; }
  gte(col: string, val: unknown): this  { this.where(col, 'gte', val); this.state.qb = this.state.qb.gte(col, val); return this; }
  lt(col: string, val: unknown): this   { this.where(col, 'lt', val);  this.state.qb = this.state.qb.lt(col, val); return this; }
  lte(col: string, val: unknown): this  { this.where(col, 'lte', val); this.state.qb = this.state.qb.lte(col, val); return this; }
  is(col: string, val: unknown): this   { this.where(col, 'is', val);  this.state.qb = this.state.qb.is(col, val); return this; }
  in<V = unknown>(col: string, vals: V[]): this    { this.where(col, 'in', vals); this.state.qb = this.state.qb.in(col, vals); return this; }
  // `val` may be a STRING array literal (`{"a","b,c"}`) as well as an array.
  // postgrest-js forwards a string verbatim as `ov.<val>` / `cs.<val>`
  // (PostgrestFilterBuilder 2.110.8) — that overload is what lets
  // `pgArrayLiteral` (@lorekit/schemas/tags) own the Postgres quoting. An
  // ARRAY is joined with a bare `,`, which mis-parses a label containing a
  // comma/brace/quote into several labels, so do NOT narrow these back to
  // `V[]`: `memories.tags` is free text with no CHECK constraint.
  overlaps<V = unknown>(col: string, val: V[] | string): this {
    this.where(col, 'ov', val);
    // deno-lint-ignore no-explicit-any -- the string|array overload isn't in the narrowed public type
    this.state.qb = (this.state.qb as any).overlaps(col, val);
    return this;
  }
  contains<V = unknown>(col: string, val: V[] | string | Record<string, unknown>): this {
    this.where(col, 'cs', val);
    // deno-lint-ignore no-explicit-any -- PostgREST builder's .contains() overloads vary by version
    this.state.qb = (this.state.qb as any).contains(col, val);
    return this;
  }
  textSearch(col: string, query: string, opts?: { type?: string; config?: string }): this {
    // The search text is the caller's — often an agent's own error output via
    // the CLI hook — so it is the one value most worth keeping out.
    this.state.filters.push(textSearchSql(col, opts?.type));
    // deno-lint-ignore no-explicit-any -- PostgREST builder lacks textSearch overload in its public type
    this.state.qb = (this.state.qb as any).textSearch(col, query, opts);
    return this;
  }
  or(filters: string, opts?: { referencedTable?: string }): this {
    // A PostgREST logic string carries values inline (keyset cursors, label
    // filters); parsed down to columns + operators, or `(?)` if unparseable.
    this.state.filters.push(postgrestLogicToSql(filters));
    this.state.qb = this.state.qb.or(filters, opts);
    return this;
  }
  not(col: string, operator: string, val: unknown): this {
    this.where(col, operator, val, true);
    // deno-lint-ignore no-explicit-any -- PostgREST builder's .not() types vary by version
    this.state.qb = (this.state.qb as any).not(col, operator, val);
    return this;
  }

  // ── ordering & pagination ─────────────────────────────────────────────────
  /**
   * `referencedTable` orders by a column of an EMBEDDED table
   * (`.select('…, orgs(*)').order('created_at', { referencedTable: 'orgs' })`).
   * It was missing from this signature while two call sites already passed it —
   * `mcp/tools.ts`'s org list and `orgs/handlers/orgs/list.ts` — so both were
   * type errors that the untyped client had been absorbing. The option is real
   * and is forwarded unchanged to postgrest; only the wrapper's declaration was
   * behind. (`or()` below already accepted it.)
   */
  order(col: string, opts?: { ascending?: boolean; referencedTable?: string }): this {
    this.state.orderBy = `${col} ${opts?.ascending === false ? 'DESC' : 'ASC'}`;
    this.state.qb = this.state.qb.order(col, opts);
    return this;
  }
  limit(n: number): this { this.state.lim = n; this.state.qb = this.state.qb.limit(n); return this; }

  // ── result modifiers ──────────────────────────────────────────────────────
  //
  // These return a SINGLE-ROW view, not `this`. `then` below resolves to
  // `PostgrestResponse<T[]>`, which was correct for a plain select and wrong
  // the moment either of these was called: postgrest returns one row, the type
  // still said array. That single discrepancy is what produced the
  // `(org as { id: string }).id` line copied across eight org handlers — the
  // cast existed to paper over an array/row mismatch the wrapper had
  // introduced, and it asserted the wrong side of it.
  //
  // Both narrow to `TracedSingleQuery<T>`, whose `data` is `T | null`: that is
  // already right for `maybeSingle` (no match ⇒ null) and for `single` (an
  // error ⇒ null with `error` set). The cast goes through `unknown` because the
  // object really is the same mutated builder — only its result shape changed,
  // which is not something the class's own generic can express.
  single(): TracedSingleQuery<T> {
    this.state.lim = 1;
    this.state.qb = this.state.qb.single();
    return this as unknown as TracedSingleQuery<T>;
  }
  maybeSingle(): TracedSingleQuery<T> {
    this.state.lim = 1;
    this.state.qb = this.state.qb.maybeSingle();
    return this as unknown as TracedSingleQuery<T>;
  }

  // ── mutations ─────────────────────────────────────────────────────────────
  insert(data: Record<string, unknown> | Record<string, unknown>[]): this {
    this.state.op = 'INSERT';
    const sample = Array.isArray(data) ? data[0] : data;
    if (sample) this.state.columns = Object.keys(sample).join(', ');
    this.state.qb = this.state.qb.insert(data);
    return this;
  }
  update(data: Record<string, unknown>, opts?: { count?: 'exact' | 'planned' | 'estimated' }): this {
    this.state.op = 'UPDATE';
    this.state.columns = Object.keys(data).join(', ');
    // Forward opts (e.g. { count: 'exact' }) — without this the row count is
    // dropped, so soft-delete/archive report archived:false even on success.
    this.state.qb = this.state.qb.update(data, opts);
    return this;
  }
  upsert(data: Record<string, unknown> | Record<string, unknown>[], opts?: { onConflict?: string }): this {
    this.state.op = 'UPSERT';
    const sample = Array.isArray(data) ? data[0] : data;
    if (sample) this.state.columns = Object.keys(sample).join(', ');
    this.state.qb = this.state.qb.upsert(data, opts);
    return this;
  }
  delete(opts?: { count?: 'exact' | 'planned' | 'estimated' }): this {
    this.state.op = 'DELETE';
    // deno-lint-ignore no-explicit-any -- PostgREST builder's .delete() opts aren't in the public type
    this.state.qb = (this.state.qb as any).delete(opts);
    return this;
  }

  // ── execution (with child span) ───────────────────────────────────────────
  /** Execute the query. Result is typed via the TracedQuery<T> generic. */
  then<R1 = PostgrestResponse<T[]>, R2 = never>(
    resolve?: ((v: PostgrestResponse<T[]>) => R1 | PromiseLike<R1>) | null,
    reject?: ((r: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    // Named by the bounded summary, NOT the statement: a span name is a
    // grouping key, and the statement used to carry filter values (511
    // distinct api span names in a week). `db.query.text` keeps the full
    // shape, parameterised.
    const summary = querySummary(this.state.op, this.state.table);
    const dbSpan = this.parent.child(summary, {
      'db.system': 'postgresql',
      'db.operation.name': this.state.op,
      'db.collection.name': this.state.table,
      'db.query.summary': summary,
      'db.query.text': buildSql(this.state),
      // The peer, so the service map draws api → Supabase. Omitted for a BYOD
      // client — see `resolveServerAddress`.
      ...(this.state.serverAddress ? { 'server.address': this.state.serverAddress } : {}),
    }, SPAN_KIND_CLIENT);

    // deno-lint-ignore no-explicit-any -- PostgREST builder is awaited as opaque; result is cast below
    const resultPromise = (this.state.qb as any) as Promise<PostgrestResponse<T[]>>;

    return resultPromise.then(
      (result) => {
        const rows = Array.isArray(result.data) ? result.data.length : result.data ? 1 : 0;
        dbSpan.setAttributes({ 'db.response.rows': rows, 'db.success': !result.error });

        if (result.error) {
          // The SQLSTATE / PostgREST code is OTel's `db.response.status_code`
          // and the most specific bounded `error.type` a DB failure has —
          // `23505`, `LK001`, `P0001` say more than `PostgrestError` does.
          const code = result.error.code || undefined;
          if (code) dbSpan.setAttributes({ 'db.response.status_code': code });
          // postgrest-js RESOLVES a failed fetch as `status: 0`, with the
          // request URL — every filter value in its query string — in the
          // message. Name the failure instead of copying it; any other message
          // keeps its text with URLs redacted.
          const detail = result.status === 0 ? 'fetch failed' : redactUrls(result.error.message);
          if (isDbTimeoutError(result.error)) {
            // The client-side deadline (db-deadline.ts) expired. A classified
            // fault with its own bounded `error.type`, not an empty-message
            // DBError: the dashboards can count `db.timeout` directly.
            dbSpan.setAttributes({ 'db.timeout': true });
            dbSpan.error(`DbTimeoutError: ${redactUrls(result.error.message)}`, DB_TIMEOUT_ERROR_TYPE);
          } else if (result.error.code === 'PGRST116') {
            // .single() no rows — expected, not an error
            dbSpan.setAttributes({ 'db.no_rows': true });
          } else if (isExpectedDbError(result.error)) {
            // A well-known, caller-addressable outcome (memory cap, org
            // permission denial, unique-constraint conflict, an RPC-raised
            // "unknown_org") that the handler above maps to a specific 4xx —
            // per the OTel semantic conventions (see `Span.clientError`'s
            // docblock), a server span should carry status=ERROR only for
            // server-side faults, not for errors caused by the caller's
            // input. Marking these ERROR inflated error-rate alerts with
            // requests the API was handling correctly (e.g. DELETE on a
            // nonexistent org resolving to a clean 404).
            dbSpan.clientError(`PostgrestError: ${detail}`, code);
          } else {
            dbSpan.error(`PostgrestError: ${detail}`, code);
          }
        }

        dbSpan.end();
        return resolve ? resolve(result) : result as unknown as R1;
      },
      (err: unknown) => {
        if (isDbTimeoutError(err)) dbSpan.setAttributes({ 'db.timeout': true });
        dbSpan.error(`${(err as Error).name}: ${redactUrls(String((err as Error)?.message))}`, isDbTimeoutError(err) ? DB_TIMEOUT_ERROR_TYPE : undefined);
        dbSpan.end();
        return reject ? reject(err) : Promise.reject(err) as Promise<R2>;
      },
    );
  }
}

/**
 * Wrap a Supabase client so every `.from()` / `.rpc()` call returns a
 * TracedQuery that auto-spans as a CLIENT span named by `db.query.summary`
 * (`SELECT memories`), with the parameterised statement in `db.query.text`.
 *
 * @example
 * ```ts
 * const db = createTracedClient(supabase, span);
 * const { data } = await db
 *   .from('memories')
 *   .select('key,value')
 *   .eq('scope', scope)
 *   .limit(50);
 * // → CLIENT span "SELECT memories"
 * //   db.query.text = "SELECT key,value FROM memories WHERE scope = $1 LIMIT $2"
 * ```
 */
/**
 * The tables `from()` accepts, and the row each one yields.
 *
 * `from()` used to be `from<T = Record<string, unknown>>(table: string)`, which
 * made every traced query untyped unless the caller remembered to pass a shape
 * — and almost none did. That is what forced the `(org as { id: string }).id`
 * cast repeated across eight org handlers: the row really was
 * `Record<string, unknown>` as far as the compiler could tell, so reading a
 * field off it needed an assertion, and the assertion was wrong (the value is a
 * row, the type said array).
 *
 * Deriving the row from the schema fixes the whole family at the source. The
 * generic is still available for the cases the schema cannot describe — a
 * `.select()` with an embedded join, where the shape is genuinely not the plain
 * table row.
 *
 * NOTE this deliberately does NOT model `.select('id')` narrowing: `from('orgs')`
 * types the row as the FULL `orgs` row whatever columns are selected. Reading a
 * column that was not selected is therefore still a runtime `undefined`, and
 * that is the honest limit of what a fluent wrapper this thin can promise —
 * `TracedQuery` exists to record SQL text, not to re-implement postgrest's
 * column inference.
 */
type PublicTables = Database['public']['Tables'];
type RowOf<K extends keyof PublicTables> = PublicTables[K]['Row'];

export function createTracedClient(supabase: DbClient, parentSpan: Span) {
  // `supabaseUrl` is a protected field on SupabaseClient — read defensively,
  // since a test double will not carry it (then the hosted URL is used).
  const serverAddress = resolveServerAddress(
    (supabase as unknown as { supabaseUrl?: unknown }).supabaseUrl,
    readEnv('SUPABASE_URL'),
  );
  return {
    from<K extends keyof PublicTables, T = RowOf<K>>(table: K): TracedQuery<T> {
      return new TracedQuery<T>(
        { table: table as string, op: 'SELECT', columns: '*', filters: [], serverAddress, qb: supabase.from(table) },
        parentSpan,
      );
    },
    rpc<T = Record<string, unknown>[]>(fn: string, args?: Record<string, unknown>, opts?: Record<string, unknown>): TracedRpcQuery<T> {
      return new TracedQuery<T>(
        // deno-lint-ignore no-explicit-any -- SupabaseClient.rpc() generic overload isn't publicly typed; cast is safe
        { table: fn, op: 'RPC', columns: '', filters: [], serverAddress, qb: (supabase as any).rpc(fn, args, opts) },
        parentSpan,
        // Same object, narrower promise: `TracedQuery.then` yields `T[]`, and an
        // RPC yields `T`. Only the result shape differs, which the class's own
        // generic cannot express.
      ) as unknown as TracedRpcQuery<T>;
    },
  };
}

export type TracedSupabaseClient = ReturnType<typeof createTracedClient>;
