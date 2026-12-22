const JSON_CT = { 'Content-Type': 'application/json' };

function h(cors: Record<string, string>): Record<string, string> {
  return { ...JSON_CT, ...cors };
}

export function ok(data: unknown, cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: h(cors) });
}
export function created(data: unknown, cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status: 201, headers: h(cors) });
}
export function noContent(cors: Record<string, string> = {}): Response {
  return new Response(null, { status: 204, headers: cors });
}
export function badRequest(message: string, details?: Record<string, unknown>, cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message, ...(details ? { details } : {}) }), { status: 400, headers: h(cors) });
}
export function unauthorized(cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: 'Authentication required', code: 'unauthorized' }), { status: 401, headers: h(cors) });
}
export function forbidden(message = 'Insufficient permissions', cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message, code: 'forbidden' }), { status: 403, headers: h(cors) });
}
export function notFound(resource = 'Resource', cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: `${resource} not found`, code: 'not_found' }), { status: 404, headers: h(cors) });
}
/**
 * 429. `code` stays `rate_limited` whichever limit refused — the usage ledger
 * classifies on it (`rest-response-outcome.ts`). A per-token refusal passes
 * `detail`, which replaces the generic text with the actionable message and
 * adds `limit_scope` / `window` / `limit` so a client can tell a burst guard
 * (retry in seconds) from a spent daily budget (retry after midnight UTC).
 */
export function tooManyRequests(
  retryAfterSeconds: number,
  cors: Record<string, string> = {},
  detail?: { message: string; window: 'minute' | 'day'; limit?: number },
): Response {
  return new Response(
    JSON.stringify({
      error: detail?.message ?? 'Too many requests',
      code: 'rate_limited',
      retryAfterSeconds,
      ...(detail ? { limit_scope: 'token', window: detail.window, ...(detail.limit !== undefined ? { limit: detail.limit } : {}) } : {}),
    }),
    { status: 429, headers: { ...h(cors), 'Retry-After': String(retryAfterSeconds) } },
  );
}
/**
 * 409 for a write whose `expected_version` is not the stored version (00120).
 * `current_version` is in the body so the caller can re-read and retry without
 * guessing; 0 means the memory does not exist.
 */
export function versionConflict(
  err: { message: string; expectedVersion: number; currentVersion: number },
  cors: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      error: err.message,
      code: 'version_conflict',
      expected_version: err.expectedVersion,
      current_version: err.currentVersion,
    }),
    { status: 409, headers: h(cors) },
  );
}
export function methodNotAllowed(cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: 'Method not allowed', code: 'method_not_allowed' }), { status: 405, headers: h(cors) });
}
export function internalError(cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: 'Internal server error', code: 'internal_error' }), { status: 500, headers: h(cors) });
}
/**
 * Short-circuit response for a dry-run request: the handler validated and
 * authorized the call but made no changes. Signals via a 200 body flag and the
 * `X-LoreKit-Dry-Run: applied` header. See `_shared/limits/dry-run.ts`.
 */
export function dryRun(cors: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify({
      dry_run: true,
      message: 'Validated and authorized; no changes were made. Set X-LoreKit-Dry-Run: false to execute.',
    }),
    { status: 200, headers: { ...h(cors), 'X-LoreKit-Dry-Run': 'applied' } },
  );
}
