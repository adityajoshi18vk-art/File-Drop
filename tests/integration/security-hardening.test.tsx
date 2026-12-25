import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveClientIp } from '../../supabase/functions/sessions/clientIp.ts';
import { constantTimeEqual } from '../../supabase/functions/sessions/crypto.ts';
import { parseAllowedOrigins } from '../../supabase/functions/sessions/cors.ts';
import { createSessionsHandler } from '../../supabase/functions/sessions/handler.ts';
import type {
  CreateSessionInput,
  JoinSessionResult,
  RateLimitResult,
  SessionRecord,
  SessionRepository,
  SessionRole,
  StorageAdapter,
  TransitionResult,
} from '../../supabase/functions/sessions/types.ts';
import { ProgressBar } from '../../src/components/common/ProgressBar';
import { PrivacyPage } from '../../src/pages/PrivacyPage';

function createRateLimitHarness(overrides?: {
  activeSessionsCount?: number;
  uploadsEnabled?: boolean;
  globalDailyUploadCap?: number;
  sessionCreateRateLimitPer10m?: number;
  joinRateLimitPer10m?: number;
  statusIpRateLimitPer10m?: number;
  statusSessionRateLimitPer10m?: number;
  uploadRateLimitPer10m?: number;
  completeRateLimitPer10m?: number;
  downloadRateLimitPer10m?: number;
  cancelRateLimitPer10m?: number;
  maxActiveSessions?: number;
  globalStorageCapBytes?: number;
}) {
  const now = new Date('2026-12-25T10:00:00.000Z');
  const sessions = new Map<string, SessionRecord>();
  const buckets = new Map<string, number>();

  const repository: SessionRepository = {
    async createSession(input: CreateSessionInput): Promise<SessionRecord> {
      const record: SessionRecord = {
        id: input.id,
        receiver_hash: input.receiver_hash,
        join_hash: input.join_hash,
        sender_hash: null,
        match_number: input.match_number,
        status: 'waiting',
        file_path: null,
        file_name: null,
        file_size: null,
        mime_type: null,
        text_body: null,
        created_at: now.toISOString(),
        expires_at: input.expires_at,
      };
      sessions.set(record.id, record);
      return record;
    },
    async getSessionById(id: string) {
      return sessions.get(id) ?? null;
    },
    async joinSession(
      sessionId: string,
      joinHash: string,
      senderHash: string,
    ): Promise<JoinSessionResult> {
      const s = sessions.get(sessionId);
      if (!s)
        return { ok: false, error_code: 'SESSION_NOT_FOUND', match_number: null, expires_at: null };
      if (!s.join_hash || !constantTimeEqual(s.join_hash, joinHash)) {
        return {
          ok: false,
          error_code: 'INVALID_JOIN_TOKEN',
          match_number: null,
          expires_at: null,
        };
      }
      sessions.set(sessionId, { ...s, status: 'joined', sender_hash: senderHash, join_hash: null });
      return { ok: true, error_code: null, match_number: s.match_number, expires_at: s.expires_at };
    },
    async transitionSession(
      sessionId: string,
      _role: SessionRole,
      _hash: string,
      targetStatus: 'cancelled' | 'done' | 'uploading' | 'ready',
    ): Promise<TransitionResult> {
      const s = sessions.get(sessionId);
      if (!s) {
        return {
          ok: false,
          error_code: 'SESSION_NOT_FOUND',
          previous_status: null,
          new_status: null,
          previous_file_path: null,
          expires_at: null,
        };
      }
      sessions.set(sessionId, { ...s, status: targetStatus });
      return {
        ok: true,
        error_code: null,
        previous_status: s.status,
        new_status: targetStatus,
        previous_file_path: s.file_path,
        expires_at: s.expires_at,
      };
    },
    async expireSessionIfOverdue() {
      return null;
    },
    async markStorageDeleted() {
      return true;
    },
    async getActiveStorageBytes() {
      return 0;
    },
    async countActiveSessions() {
      return overrides?.activeSessionsCount ?? sessions.size;
    },
    async checkRateLimit(bucketKey: string, limit: number): Promise<RateLimitResult> {
      const next = (buckets.get(bucketKey) ?? 0) + 1;
      buckets.set(bucketKey, next);
      return {
        allowed: next <= limit,
        current_count: next,
        limit_max: limit,
        retry_after_seconds: 600,
      };
    },
  };

  const storage: StorageAdapter = {
    async createSignedUploadUrl(path: string) {
      return { uploadUrl: `https://storage.local/${path}`, expiresInSeconds: 120 };
    },
    async createSignedDownloadUrl(path: string) {
      return `https://storage.local/${path}`;
    },
    async getObjectMetadata() {
      return null;
    },
    async downloadObjectBytes() {
      return null;
    },
    async removeObjects() {},
    async listSessionObjects() {
      return [];
    },
  };

  const handler = createSessionsHandler({
    repository,
    storage,
    allowedOrigins: parseAllowedOrigins('https://filedrop.example'),
    ipHashPepper: 'test-ip-hash-pepper-at-least-32-chars-long-004',
    trustedProxy: { trustCfConnectingIp: true },
    now: () => now,
    ...overrides,
  });

  return { handler, buckets, sessions };
}

describe('trusted client IP resolution (regression)', () => {
  it('prefers cf-connecting-ip over spoofed X-Forwarded-For only when explicitly enabled', () => {
    const req = new Request('https://api.example/sessions', {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'x-forwarded-for': '1.2.3.4, 203.0.113.10',
      },
    });
    expect(resolveClientIp(req)).toBe('unknown');
    expect(resolveClientIp(req, { trustCfConnectingIp: true })).toBe('203.0.113.10');
  });

  it('ignores X-Forwarded-For by default and rejects malformed header injection', () => {
    const spoofed = new Request('https://api.example/sessions', {
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });
    expect(resolveClientIp(spoofed)).toBe('unknown');

    const badCf = new Request('https://api.example/sessions', {
      headers: { 'cf-connecting-ip': 'not-an-ip; DROP TABLE sessions' },
    });
    expect(resolveClientIp(badCf, { trustCfConnectingIp: true })).toBe('unknown');
  });

  it('reads X-Forwarded-For strictly from the right when trustedProxyHops is set', () => {
    const req = new Request('https://api.example/sessions', {
      headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.22' },
    });
    expect(resolveClientIp(req, { trustXForwardedFor: true, trustedProxyHops: 1 })).toBe(
      '198.51.100.22',
    );
  });
});

describe('rate limiting, abuse caps, and hardened API headers', () => {
  it('enforces session creation rate limit (with Retry-After) and ignores spoofed XFF', async () => {
    const { handler } = createRateLimitHarness({ sessionCreateRateLimitPer10m: 2 });

    const makeReq = (spoofedXff: string) =>
      new Request('https://api.example/functions/v1/sessions', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.50',
          'x-forwarded-for': spoofedXff,
        },
      });

    const r1 = await handler(makeReq('10.0.0.1'));
    const r2 = await handler(makeReq('10.0.0.2'));
    const r3 = await handler(makeReq('10.0.0.3'));

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);
    expect(r3.headers.get('retry-after')).toBe('600');

    // Security headers present on responses
    expect(r1.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r1.headers.get('x-frame-options')).toBe('DENY');
    expect(r1.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r1.headers.get('cache-control')).toContain('no-store');
    expect(r1.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('enforces max concurrent active sessions and upload kill switch', async () => {
    const full = createRateLimitHarness({ maxActiveSessions: 5, activeSessionsCount: 5 });
    const res = await full.handler(
      new Request('https://api.example/functions/v1/sessions', { method: 'POST' }),
    );
    expect(res.status).toBe(503);
    expect((await res.json()) as { error: string }).toMatchObject({ error: 'CAPACITY_REACHED' });

    const disabled = createRateLimitHarness({ uploadsEnabled: false });
    const created = (await (
      await disabled.handler(
        new Request('https://api.example/functions/v1/sessions', { method: 'POST' }),
      )
    ).json()) as { id: string; join_token: string };
    const joined = (await (
      await disabled.handler(
        new Request(`https://api.example/functions/v1/sessions/${created.id}/join`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${created.join_token}` },
        }),
      )
    ).json()) as { sender_secret: string };

    const upRes = await disabled.handler(
      new Request(`https://api.example/functions/v1/sessions/${created.id}/upload-url`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${joined.sender_secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ file_name: 'a.pdf', file_size: 100, mime_type: 'application/pdf' }),
      }),
    );
    expect(upRes.status).toBe(503);
    expect((await upRes.json()) as { error: string }).toMatchObject({ error: 'UPLOADS_DISABLED' });
  });

  it('enforces per-session status polling limit and global daily upload cap', async () => {
    const h = createRateLimitHarness({
      statusSessionRateLimitPer10m: 2,
      globalDailyUploadCap: 1,
    });
    const created = (await (
      await h.handler(new Request('https://api.example/functions/v1/sessions', { method: 'POST' }))
    ).json()) as { id: string; receiver_secret: string; join_token: string };
    const joined = (await (
      await h.handler(
        new Request(`https://api.example/functions/v1/sessions/${created.id}/join`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${created.join_token}` },
        }),
      )
    ).json()) as { sender_secret: string };

    const statusReq = () =>
      new Request(`https://api.example/functions/v1/sessions/${created.id}`, {
        headers: { Authorization: `Bearer ${created.receiver_secret}` },
      });
    expect((await h.handler(statusReq())).status).toBe(200);
    expect((await h.handler(statusReq())).status).toBe(200);
    expect((await h.handler(statusReq())).status).toBe(429);

    const uploadReq = () =>
      new Request(`https://api.example/functions/v1/sessions/${created.id}/upload-url`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${joined.sender_secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ file_name: 'a.pdf', file_size: 100, mime_type: 'application/pdf' }),
      });
    expect((await h.handler(uploadReq())).status).toBe(200);
    expect((await h.handler(uploadReq())).status).toBe(429);
  });
});

describe('CSP-safe ProgressBar and PrivacyPage', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('renders native progress element with zero inline style attribute', () => {
    render(<ProgressBar value={55} label="Upload progress" />);
    const bar = screen.getByRole('progressbar', { name: 'Upload progress' });
    expect(bar.tagName).toBe('PROGRESS');
    expect(bar).toHaveAttribute('value', '55');
    expect(bar.getAttribute('style')).toBeNull();
  });

  it('renders PrivacyPage honestly with placeholder notice and v1 encryption disclosure', () => {
    vi.stubEnv('VITE_CONTACT_EMAIL', 'replace-with-abuse-contact@example.com');
    render(
      <MemoryRouter>
        <PrivacyPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/not end-to-end encrypted in v1/i);
    expect(screen.getByText(/Abuse contact address not configured yet/i)).toBeInTheDocument();
  });
});
