/**
 * LoreKit public health check — no JWT required.
 * Deploy with: supabase functions deploy health --no-verify-jwt
 *
 * Returns:
 *   200 { status: "ok", db: "ok", version: "1.0.0", ts: "<iso>" }
 *   503 { status: "degraded", db: "error", error: "<message>", ... }
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import { traceRequest, createTracedClient } from '../_shared/telemetry/otel.ts';
import type { Database } from '../_shared/db/database.types.ts';
import { createDeadlineFetch, DB_TIMEOUT_CODE, DB_TIMEOUT_ERROR_TYPE, DbTimeoutError, dbHealthDeadlineMs, isDbTimeoutError } from '../_shared/db/db-deadline.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const VERSION = '1.0.0';

Deno.serve(async (req: Request) => {
  const ts = new Date().toISOString();

  return traceRequest(req, 'lorekit.health', async (span) => {
    span.setAttributes({ 'http.route': '/health' });
    let dbStatus: 'ok' | 'error' = 'ok';
    let dbError: string | undefined;
    let timedOut = false;

    try {
      const supabase = createClient<Database>(SUPABASE_URL, SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
        // Shorter than the API default: the synthetic check must see a stall fast.
        global: { fetch: createDeadlineFetch(dbHealthDeadlineMs) },
      });
      const tracedDb = createTracedClient(supabase, span);
      const { error } = await tracedDb
        .from('memories')
        .select('id', { head: true, count: 'exact' })
        .limit(1);
      if (error) throw isDbTimeoutError(error) ? new DbTimeoutError(dbHealthDeadlineMs()) : new Error(error.message);
    } catch (err) {
      dbStatus = 'error';
      timedOut = isDbTimeoutError(err);
      // Never an empty message: a timeout names itself, any other empty one says so.
      dbError = (err as Error).message || 'database error (no message)';
      span.error(timedOut ? `DbTimeoutError: ${dbError}` : `DBError: ${dbError}`, timedOut ? DB_TIMEOUT_ERROR_TYPE : undefined);
    }

    const healthy = dbStatus === 'ok';
    const body = JSON.stringify({
      status: healthy ? 'ok' : 'degraded',
      version: VERSION,
      db: dbStatus,
      ...(dbError ? { error: dbError } : {}),
      ...(timedOut ? { code: DB_TIMEOUT_CODE } : {}),
      ts,
    });

    return new Response(body, {
      status: healthy ? 200 : timedOut ? 504 : 503,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, max-age=30',
      },
    });
  });
});
