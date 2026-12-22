import { describe, it, expect } from 'vitest';
import { decideTokenRateLimit, tokenRateLimitMessage, type BlockedTokenRateLimit } from './token-rate-limit.js';

const URL = 'https://example.test';

describe('decideTokenRateLimit', () => {
  it('lets an allowed row through', () => {
    expect(decideTokenRateLimit({ allowed: true, breached_window: 'day', current_count: 3, limit_value: 5000, retry_after_seconds: 0 })).toEqual({
      allowed: true,
    });
  });

  it('blocks a minute refusal with its limit and Retry-After', () => {
    expect(
      decideTokenRateLimit({ allowed: false, breached_window: 'minute', current_count: 241, limit_value: 240, retry_after_seconds: 17 }),
    ).toEqual({ allowed: false, window: 'minute', limit: 240, retryAfterSeconds: 17 });
  });

  it('blocks a day refusal and keeps its window', () => {
    expect(
      decideTokenRateLimit({ allowed: false, breached_window: 'day', current_count: 5001, limit_value: 5000, retry_after_seconds: 30_000 }),
    ).toEqual({ allowed: false, window: 'day', limit: 5000, retryAfterSeconds: 30_000 });
  });

  it('fails open on a missing, null or non-object row', () => {
    for (const row of [undefined, null, 'denied', 0, false]) {
      expect(decideTokenRateLimit(row)).toEqual({ allowed: true });
    }
  });

  it('fails open unless the row says allowed is exactly false', () => {
    expect(decideTokenRateLimit({})).toEqual({ allowed: true });
    expect(decideTokenRateLimit({ allowed: null })).toEqual({ allowed: true });
    expect(decideTokenRateLimit({ allowed: 0 })).toEqual({ allowed: true });
  });

  it('never returns a Retry-After below 1 second on a refusal', () => {
    for (const retry_after_seconds of [0, -5, null, undefined, 'soon']) {
      const d = decideTokenRateLimit({ allowed: false, breached_window: 'minute', limit_value: 240, retry_after_seconds });
      expect(d).toMatchObject({ allowed: false });
      expect((d as BlockedTokenRateLimit).retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }
  });

  it('treats an unknown window as the minute window and drops an unusable limit', () => {
    expect(decideTokenRateLimit({ allowed: false, breached_window: 'week', limit_value: 0, retry_after_seconds: 9 })).toEqual({
      allowed: false,
      window: 'minute',
      retryAfterSeconds: 9,
    });
  });
});

describe('tokenRateLimitMessage', () => {
  const day: BlockedTokenRateLimit = { allowed: false, window: 'day', limit: 4321, retryAfterSeconds: 3 * 3600 + 5 };
  const minute: BlockedTokenRateLimit = { allowed: false, window: 'minute', limit: 77, retryAfterSeconds: 45 };

  it('names the daily window, quotes the limit from the row and says how long to wait', () => {
    const m = tokenRateLimitMessage(day, URL);
    expect(m).toContain('daily request limit of 4321');
    expect(m).toContain('Retry after 4 hours');
    expect(m).toContain('per token');
  });

  it('names the per-minute window with its own limit and a seconds wait', () => {
    const m = tokenRateLimitMessage(minute, URL);
    expect(m).toContain('per-minute request limit of 77');
    expect(m).toContain('Retry after 45s');
    expect(m).not.toContain('daily');
  });

  it('says other tokens are unaffected, how to raise the limit, and where', () => {
    const m = tokenRateLimitMessage(minute, URL);
    expect(m).toContain('Other tokens on your account are not affected');
    expect(m).toContain('raise this limit');
    expect(m).toContain(URL);
  });

  it('carries no limit of its own: with no limit on the row it names none', () => {
    const m = tokenRateLimitMessage({ allowed: false, window: 'day', retryAfterSeconds: 90 }, URL);
    expect(m).toContain('daily request limit (counted');
    expect(m).not.toMatch(/\b(240|5000|5,000)\b/);
  });

  it('switches wait units: seconds, then minutes, then hours', () => {
    const wait = (retryAfterSeconds: number) => tokenRateLimitMessage({ allowed: false, window: 'minute', limit: 1, retryAfterSeconds }, URL);
    expect(wait(119)).toContain('Retry after 119s');
    expect(wait(120)).toContain('Retry after 2 minutes');
    expect(wait(7199)).toContain('Retry after 120 minutes');
    expect(wait(7200)).toContain('Retry after 2 hours');
  });
});
