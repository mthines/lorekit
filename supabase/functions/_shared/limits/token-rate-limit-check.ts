/**
 * The edge's one call to `lorekit_check_token_rate_limit` (00133), shared by the
 * REST router and the MCP server so both transports bound a token the same way.
 *
 * Edge-only: it needs Deno's `Deno.env` and the traced DB client, so it cannot
 * be mirrored into mcp-core. The part worth testing — the row → decision rule
 * and the 429 text — is the import-free `token-rate-limit.ts` next to it.
 */
import { createTracedClient, type Span } from '../telemetry/otel.ts';
import type { DbClient } from '../db/db-client.ts';
import { decideTokenRateLimit, tokenRateLimitMessage, type BlockedTokenRateLimit, type TokenRateLimitDecision } from './token-rate-limit.ts';

/** Same override the per-user message honours (`mcp/limits.ts`). */
const DEFAULT_LOREKIT_URL = 'https://lorekit.io';

export function blockedTokenMessage(blocked: BlockedTokenRateLimit): string {
  return tokenRateLimitMessage(blocked, Deno.env.get('LOREKIT_APP_URL') || DEFAULT_LOREKIT_URL);
}

/**
 * Count one request against the token's minute and day windows.
 *
 * Fails OPEN on an RPC error, like the per-user check: availability over strict
 * throttling. The caller must only ask for an api_key request (`tokenId` set);
 * JWT and service-role callers have no token and are never limited this way.
 */
export async function checkTokenRateLimit(
  db: DbClient,
  tokenId: string,
  userId: string,
  span: Span,
): Promise<TokenRateLimitDecision> {
  const tracedDb = createTracedClient(db, span);
  try {
    const { data, error } = await tracedDb.rpc('lorekit_check_token_rate_limit', {
      p_token_id: tokenId,
      p_user_id: userId,
    });
    if (error) {
      span.error(`TokenRateLimitRpcError: ${error.message}`);
      return { allowed: true };
    }
    const decision = decideTokenRateLimit(Array.isArray(data) ? data[0] : data);
    span.setAttributes({
      'rate_limit.token.allowed': decision.allowed,
      ...(decision.allowed ? {} : { 'rate_limit.token.window': decision.window }),
      ...(!decision.allowed && decision.limit !== undefined ? { 'rate_limit.token.limit_value': decision.limit } : {}),
    });
    return decision;
  } catch (err) {
    span.error(`TokenRateLimitException: ${(err as Error).message}`);
    return { allowed: true };
  }
}
