import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { listPendingInvitesForMe } from './org-invites';

const { getUser, createServerClient } = vi.hoisted(() => ({
  getUser: vi.fn(),
  createServerClient: vi.fn(),
}));
vi.mock('@/lib/auth/verified-user', () => ({ getVerifiedUser: getUser }));
vi.mock('@/lib/supabase/server', () => ({ createServerClient }));
vi.mock('@/lib/audit-log', () => ({ recordAuditEvent: vi.fn() }));
vi.mock('@/lib/invite-email', () => ({ sendInviteEmail: vi.fn() }));

describe('listPendingInvitesForMe', () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(async () => Response.json([{ id: 'invite-135' }]));
    createServerClient.mockReturnValue(createClient('https://example.test', 'fixture-key', {
      global: { fetch },
      auth: { persistSession: false, autoRefreshToken: false },
    }));
  });

  it('queries pending invites for the linked GitHub login from Auth', async () => {
    getUser.mockResolvedValue({
      identities: [
        { provider: 'github', identity_data: { user_name: 'Octocat-135' } },
        { provider: 'gitlab', identity_data: { user_name: 'Other-Provider' } },
      ],
    });

    expect(await listPendingInvitesForMe()).toMatchObject([{ id: 'invite-135' }]);
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.pathname).toBe('/rest/v1/org_invites');
    expect(url.searchParams.get('status')).toBe('eq.pending');
    expect(url.searchParams.get('or')).toBe('(invitee_handle.eq."octocat-135")');
  });

  it('keeps email invites available without a linked OAuth provider', async () => {
    getUser.mockResolvedValue({ email: 'Teammate@Example.test' });

    expect(await listPendingInvitesForMe()).toMatchObject([{ id: 'invite-135' }]);
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.searchParams.get('or')).toBe('(invitee_email.eq."teammate@example.test")');
  });

  it('returns no personal invites without a usable Auth identity', async () => {
    getUser.mockResolvedValue({ identities: [{ provider: 'github', identity_data: {} }] });

    expect(await listPendingInvitesForMe()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
});
