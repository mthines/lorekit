/**
 * Run with: deno test --no-check supabase/functions/_shared/telemetry/otel.environment-override.test.ts
 * (--no-check: the surrounding tree needs the full Supabase import-map to typecheck.)
 */
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { resolveEnvironmentOverride } from './otel.ts';

function withHeader(value: string): Request {
  return new Request('https://lorekit.io/', { headers: { 'x-lorekit-deployment-environment': value } });
}

Deno.test('the synthetic environments the smoke suites and the release probe send are honoured', () => {
  assertEquals(resolveEnvironmentOverride(withHeader('test')), 'test');
  assertEquals(resolveEnvironmentOverride(withHeader('Test-Baseline ')), 'test-baseline');
});

Deno.test('a caller cannot relabel itself as a real environment', () => {
  assertEquals(resolveEnvironmentOverride(withHeader('production')), undefined);
  assertEquals(resolveEnvironmentOverride(withHeader('preview')), undefined);
  assertEquals(resolveEnvironmentOverride(new Request('https://lorekit.io/')), undefined);
});
