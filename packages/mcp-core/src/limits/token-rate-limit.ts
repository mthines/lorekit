/**
 * Per-API-token request limits: turn the `lorekit_check_token_rate_limit` row
 * into a decision, and a refusal into an actionable message.
 *
 * The limits themselves (a per-minute and a per-day cap per token) live in the
 * database — `plans`, a per-user `user_limits` override, resolved by
 * `lorekit_get_limit` (supabase/migrations/00133_token_rate_limits.sql). Nothing
 * here knows a number: the message quotes whatever limit the row reports.
 *
 * Import-free on purpose: mirrored byte-for-byte (comments aside) into
 * supabase/functions/_shared/limits/token-rate-limit.ts, which both edge
 * transports (the REST router and the MCP server) import. `edge-parity.spec.ts`
 * fails when the two drift.
 */

/** Which window refused the request: the burst guard or the daily budget. */
export type TokenLimitWindow = 'minute' | 'day';

export type TokenRateLimitDecision =
  | { allowed: true }
  | { allowed: false; window: TokenLimitWindow; limit?: number; retryAfterSeconds: number };

export type BlockedTokenRateLimit = Extract<TokenRateLimitDecision, { allowed: false }>;

/** Fallback wait when a refusal arrives without a usable Retry-After. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

/**
 * Read one row of `lorekit_check_token_rate_limit`. Fails OPEN: anything but an
 * explicit `allowed: false` lets the request through, the same posture as the
 * per-user check — a database blip must not turn into a 429 for every token.
 */
export function decideTokenRateLimit(row: unknown): TokenRateLimitDecision {
  if (row === null || typeof row !== 'object') return { allowed: true };
  const r = row as Record<string, unknown>;
  if (r['allowed'] !== false) return { allowed: true };

  const limit = Number(r['limit_value']);
  const retry = Number(r['retry_after_seconds']);
  return {
    allowed: false,
    window: r['breached_window'] === 'day' ? 'day' : 'minute',
    ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
    retryAfterSeconds: Number.isFinite(retry) && retry >= 1 ? Math.ceil(retry) : DEFAULT_RETRY_AFTER_SECONDS,
  };
}

function waitPhrase(seconds: number): string {
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.ceil(seconds / 60)} minutes`;
  return `${Math.ceil(seconds / 3600)} hours`;
}

/**
 * The 429 body text. Says which limit was hit, that it is per token (so the
 * caller knows other tokens are unaffected), when to retry, and what to do.
 */
export function tokenRateLimitMessage(blocked: BlockedTokenRateLimit, appUrl: string): string {
  const limit = blocked.limit !== undefined ? ` of ${blocked.limit}` : '';
  const hit =
    blocked.window === 'day'
      ? `This API token has used its daily request limit${limit} (counted per token, per UTC day).`
      : `This API token is over its per-minute request limit${limit} (counted per token).`;
  return (
    `${hit} Retry after ${waitPhrase(blocked.retryAfterSeconds)}. ` +
    `If a script or agent polls, poll less often or cache the result. ` +
    `Other tokens on your account are not affected; to raise this limit, contact support — see ${appUrl}.`
  );
}
