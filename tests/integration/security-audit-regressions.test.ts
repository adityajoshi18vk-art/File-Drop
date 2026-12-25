import { describe, expect, it, vi } from 'vitest';
import { createCleanupHandler } from '../../supabase/functions/cleanup/cleanupHandler.ts';
import type {
  CleanupRepository,
  CleanupStorageAdapter,
} from '../../supabase/functions/cleanup/types.ts';
import { isValidIpLiteral, resolveClientIp } from '../../supabase/functions/sessions/clientIp.ts';
import { parseAllowedOrigins } from '../../supabase/functions/sessions/cors.ts';
import { constantTimeEqualHashed } from '../../supabase/functions/sessions/crypto.ts';
import {
  MAX_FILE_SIZE_BYTES,
  containsAsciiBytes,
  inspectUploadedBytes,
  isValidUtf8Chunked,
  sanitizeAndValidateFilename,
  sanitizeDownloadFilename,
} from '../../supabase/functions/sessions/fileValidation.ts';
import { createSessionsHandler } from '../../supabase/functions/sessions/handler.ts';
import { validateServerTextSubmission } from '../../supabase/functions/sessions/textValidation.ts';
import type {
  CreateSessionInput,
  JoinSessionResult,
  RateLimitResult,
  ReserveUploadSlotResult,
  SessionRecord,
  SessionRepository,
  SessionRole,
  StorageAdapter,
  TransitionPayload,
  TransitionResult,
} from '../../supabase/functions/sessions/types.ts';
import {
  MAX_JSON_BODY_BYTES,
  parseOptionalJson,
  parseSessionsRoute,
} from '../../supabase/functions/sessions/validation.ts';
import { validateFilename } from '../../src/lib/validation';
import { validateSignedStorageUrl } from '../../src/services/sessionsApi';
import { isSafeHttpUrl } from '../../src/utils/safeLinks';

const TEST_PEPPER = 'audit-regression-ip-hash-pepper-at-least-32-chars!';
const APP_ORIGIN = 'https://filedrop.example';

function createAtomicQuotaHarness(options?: {
  globalStorageCapBytes?: number;
  maxUploadUrlsPerSession?: number;
  ipHashPepper?: string;
  failSignedUploadOnce?: boolean;
  failListSessionObjects?: boolean;
  storedMimeTypeOverride?: string | null;
  statusIpRateLimitPer10m?: number;
}) {
  const now = new Date('2026-12-25T12:00:00.000Z');
  const sessions = new Map<string, SessionRecord & { issued_upload_paths: string[] }>();
  const objects = new Map<string, Uint8Array>();
  const rateCounts = new Map<string, number>();
  let getSessionCalls = 0;
  let signedUploadFailuresLeft = options?.failSignedUploadOnce ? 1 : 0;

  const repository: SessionRepository = {
    async createSession(input: CreateSessionInput): Promise<SessionRecord> {
      const rec = {
        id: input.id,
        flow_type: 'qr' as const,
        receiver_hash: input.receiver_hash,
        join_hash: input.join_hash,
        sender_hash: null,
        match_number: input.match_number,
        status: 'waiting' as const,
        file_path: null,
        file_name: null,
        file_size: null,
        mime_type: null,
        text_body: null,
        upload_url_count: 0,
        reserved_bytes: 0,
        issued_upload_paths: [] as string[],
        created_at: now.toISOString(),
        expires_at: input.expires_at,
      };
      sessions.set(rec.id, rec);
      return { ...rec, issued_upload_paths: [...rec.issued_upload_paths] };
    },
    async getSessionById(sessionId: string): Promise<SessionRecord | null> {
      getSessionCalls += 1;
      const rec = sessions.get(sessionId);
      return rec ? { ...rec, issued_upload_paths: [...rec.issued_upload_paths] } : null;
    },
    async joinSession(
      sessionId: string,
      _joinHash: string,
      senderHash: string,
    ): Promise<JoinSessionResult> {
      const rec = sessions.get(sessionId);
      if (!rec) {
        return { ok: false, error_code: 'SESSION_NOT_FOUND', match_number: null, expires_at: null };
      }
      sessions.set(sessionId, { ...rec, status: 'joined', sender_hash: senderHash, join_hash: null });
      return { ok: true, error_code: null, match_number: rec.match_number, expires_at: rec.expires_at };
    },
    async reserveUploadSlot(
      sessionId: string,
      _senderHash: string,
      filePath: string,
      fileName: string,
      fileSize: number,
      mimeType: string,
      globalStorageCapBytes: number,
      maxUploadUrls: number,
    ): Promise<ReserveUploadSlotResult> {
      const rec = sessions.get(sessionId);
      if (!rec) {
        return {
          ok: false,
          error_code: 'SESSION_NOT_FOUND',
          previous_file_path: null,
          issued_upload_paths: [],
          expires_at: null,
          upload_url_count: 0,
          reserved_bytes: 0,
        };
      }
      const currentCount = rec.upload_url_count ?? 0;
      if (currentCount >= maxUploadUrls) {
        return {
          ok: false,
          error_code: 'UPLOAD_RETRY_LIMIT_REACHED',
          previous_file_path: rec.file_path,
          issued_upload_paths: [...rec.issued_upload_paths],
          expires_at: rec.expires_at,
          upload_url_count: currentCount,
          reserved_bytes: rec.reserved_bytes ?? 0,
        };
      }
      let totalBytes = 0;
      for (const s of sessions.values()) {
        totalBytes += Math.max(s.file_size ?? 0, s.reserved_bytes ?? 0);
      }
      if (totalBytes + MAX_FILE_SIZE_BYTES > globalStorageCapBytes) {
        return {
          ok: false,
          error_code: 'STORAGE_CAP_REACHED',
          previous_file_path: rec.file_path,
          issued_upload_paths: [...rec.issued_upload_paths],
          expires_at: rec.expires_at,
          upload_url_count: currentCount,
          reserved_bytes: rec.reserved_bytes ?? 0,
        };
      }
      const prevPath = rec.file_path;
      const nextPaths = [...rec.issued_upload_paths, filePath];
      const nextReserved = (rec.reserved_bytes ?? 0) + MAX_FILE_SIZE_BYTES;
      sessions.set(sessionId, {
        ...rec,
        status: 'uploading',
        file_path: filePath,
        file_name: fileName,
        file_size: fileSize,
        mime_type: mimeType,
        upload_url_count: currentCount + 1,
        reserved_bytes: nextReserved,
        issued_upload_paths: nextPaths,
      });
      return {
        ok: true,
        error_code: null,
        previous_file_path: prevPath,
        issued_upload_paths: nextPaths,
        expires_at: rec.expires_at,
        upload_url_count: currentCount + 1,
        reserved_bytes: nextReserved,
      };
    },
    async releaseUploadReservation(
      sessionId: string,
      _senderHash: string,
      failedPath: string,
    ): Promise<boolean> {
      const rec = sessions.get(sessionId);
      if (!rec || !rec.issued_upload_paths.includes(failedPath)) return false;
      const remaining = rec.issued_upload_paths.filter((p) => p !== failedPath);
      sessions.set(sessionId, {
        ...rec,
        reserved_bytes: Math.max(0, (rec.reserved_bytes ?? 0) - MAX_FILE_SIZE_BYTES),
        upload_url_count: Math.max(0, (rec.upload_url_count ?? 0) - 1),
        issued_upload_paths: remaining,
      });
      return true;
    },
    async transitionSession(
      sessionId: string,
      _actorRole: SessionRole,
      _actorHash: string,
      targetStatus: 'cancelled' | 'done' | 'uploading' | 'ready',
      payload?: TransitionPayload,
    ): Promise<TransitionResult> {
      const rec = sessions.get(sessionId);
      if (!rec) {
        return {
          ok: false,
          error_code: 'SESSION_NOT_FOUND',
          previous_status: null,
          new_status: null,
          previous_file_path: null,
          expires_at: null,
        };
      }
      const prevStatus = rec.status;
      const prevPath = rec.file_path;
      sessions.set(sessionId, {
        ...rec,
        status: targetStatus,
        file_size: payload?.file_size ?? rec.file_size,
        mime_type: payload?.mime_type ?? rec.mime_type,
        reserved_bytes: targetStatus === 'ready' ? 0 : rec.reserved_bytes,
      });
      return {
        ok: true,
        error_code: null,
        previous_status: prevStatus,
        new_status: targetStatus,
        previous_file_path: prevPath,
        expires_at: rec.expires_at,
      };
    },
    async expireSessionIfOverdue() {
      return null;
    },
    async markStorageDeleted(sessionId: string) {
      const rec = sessions.get(sessionId);
      if (!rec) return false;
      sessions.set(sessionId, {
        ...rec,
        file_path: null,
        file_name: null,
        file_size: null,
        mime_type: null,
        reserved_bytes: 0,
        issued_upload_paths: [],
      });
      return true;
    },
    async getActiveStorageBytes() {
      let total = 0;
      for (const s of sessions.values()) {
        total += Math.max(s.file_size ?? 0, s.reserved_bytes ?? 0);
      }
      return total;
    },
    async countActiveSessions() {
      return sessions.size;
    },
    async checkRateLimit(bucketKey: string, limit: number): Promise<RateLimitResult> {
      const next = (rateCounts.get(bucketKey) ?? 0) + 1;
      rateCounts.set(bucketKey, next);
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
      if (signedUploadFailuresLeft > 0) {
        signedUploadFailuresLeft -= 1;
        throw new Error('Simulated signed URL outage');
      }
      return { uploadUrl: `https://proj.supabase.co/storage/v1/upload/${path}`, expiresInSeconds: 120 };
    },
    async createSignedDownloadUrl(path: string) {
      return `https://proj.supabase.co/storage/v1/download/${path}`;
    },
    async getObjectMetadata(path: string) {
      const bytes = objects.get(path);
      if (!bytes) return null;
      return {
        path,
        size: bytes.byteLength,
        mimeType:
          options?.storedMimeTypeOverride !== undefined
            ? options.storedMimeTypeOverride
            : 'application/pdf',
      };
    },
    async downloadObjectBytes(path: string) {
      return objects.get(path) ?? null;
    },
    async removeObjects(paths: readonly string[]) {
      for (const p of paths) objects.delete(p);
    },
    async listSessionObjects(sessionId: string) {
      if (options?.failListSessionObjects) {
        throw new Error('Simulated storage list failure');
      }
      return Array.from(objects.keys()).filter((k) => k.startsWith(`${sessionId}/`));
    },
  };

  const handler = createSessionsHandler({
    repository,
    storage,
    allowedOrigins: parseAllowedOrigins(APP_ORIGIN),
    ipHashPepper: options && 'ipHashPepper' in options ? options.ipHashPepper : TEST_PEPPER,
    globalStorageCapBytes: options?.globalStorageCapBytes ?? 500 * 1024 * 1024,
    maxUploadUrlsPerSession: options?.maxUploadUrlsPerSession ?? 3,
    statusIpRateLimitPer10m: options?.statusIpRateLimitPer10m ?? 600,
    now: () => now,
  });

  async function pairSession() {
    const createRes = await handler(
      new Request('https://api.example/functions/v1/sessions', { method: 'POST' }),
    );
    const created = (await createRes.json()) as {
      id: string;
      receiver_secret: string;
      join_token: string;
    };
    const joinRes = await handler(
      new Request(`https://api.example/functions/v1/sessions/${created.id}/join`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.join_token}` },
      }),
    );
    const joined = (await joinRes.json()) as { sender_secret: string };
    return {
      sessionId: created.id,
      receiverSecret: created.receiver_secret,
      senderSecret: joined.sender_secret,
    };
  }

  return {
    handler,
    sessions,
    objects,
    pairSession,
    getSessionCalls: () => getSessionCalls,
    resetSessionCalls: () => {
      getSessionCalls = 0;
    },
  };
}

describe('F-01: atomic storage quota reservation & issued path cleanup', () => {
  it('reserves 25 MiB per unverified URL, blocks concurrent quota bypass, and caps retries at 3', async () => {
    // Cap holds exactly 2 × 25 MiB unverified upload slots.
    const h = createAtomicQuotaHarness({ globalStorageCapBytes: MAX_FILE_SIZE_BYTES * 2 });
    const s1 = await h.pairSession();

    const makeUploadReq = (fileSize = 1) =>
      h.handler(
        new Request(`https://api.example/functions/v1/sessions/${s1.sessionId}/upload-url`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s1.senderSecret}`,
            'Content-Type': 'application/json',
          },
          // Declaring 1 byte must NOT bypass the 25 MiB worst-case reservation.
          body: JSON.stringify({
            file_name: 'tiny.pdf',
            file_size: fileSize,
            mime_type: 'application/pdf',
          }),
        }),
      );

    const results = await Promise.all([makeUploadReq(1), makeUploadReq(1), makeUploadReq(1)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect(results.filter((r) => r.status === 507)).toHaveLength(1);

    // Retry limit cap of 3 per session enforced even when storage cap is ample.
    const h2 = createAtomicQuotaHarness({ globalStorageCapBytes: MAX_FILE_SIZE_BYTES * 10 });
    const s2 = await h2.pairSession();
    const req2 = () =>
      h2.handler(
        new Request(`https://api.example/functions/v1/sessions/${s2.sessionId}/upload-url`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s2.senderSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            file_name: 'doc.pdf',
            file_size: 100,
            mime_type: 'application/pdf',
          }),
        }),
      );

    expect((await req2()).status).toBe(200);
    expect((await req2()).status).toBe(200);
    expect((await req2()).status).toBe(200);
    const fourth = await req2();
    expect(fourth.status).toBe(429);
    expect(((await fourth.json()) as { error: string }).error).toBe('UPLOAD_RETRY_LIMIT_REACHED');
    expect(h2.sessions.get(s2.sessionId)?.issued_upload_paths).toHaveLength(3);
  });

  it('releases reservation when signed upload URL generation fails and purges all issued paths on cancel', async () => {
    const h = createAtomicQuotaHarness({ failSignedUploadOnce: true });
    const s = await h.pairSession();

    const upReq = () =>
      h.handler(
        new Request(`https://api.example/functions/v1/sessions/${s.sessionId}/upload-url`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s.senderSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            file_name: 'retry.pdf',
            file_size: 512,
            mime_type: 'application/pdf',
          }),
        }),
      );

    expect((await upReq()).status).toBe(500);
    expect(h.sessions.get(s.sessionId)?.reserved_bytes).toBe(0);
    expect(h.sessions.get(s.sessionId)?.upload_url_count).toBe(0);

    expect((await upReq()).status).toBe(200);
    expect((await upReq()).status).toBe(200);
    const issued = h.sessions.get(s.sessionId)?.issued_upload_paths ?? [];
    expect(issued).toHaveLength(2);
    // Simulate late uploads landing on BOTH previously issued paths.
    for (const p of issued) h.objects.set(p, new TextEncoder().encode('%PDF-1.7\n'));

    const delRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${s.sessionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${s.receiverSecret}` },
      }),
    );
    expect(delRes.status).toBe(200);
    expect(h.objects.size).toBe(0);
  });
});

describe('F-02: pre-lookup rate limiting, 16 KiB JSON cap, and low-memory inspection', () => {
  it('blocks unauthenticated DB reads once per-IP rate limit is reached', async () => {
    const h = createAtomicQuotaHarness({ statusIpRateLimitPer10m: 2 });
    h.resetSessionCalls();

    const probe = () =>
      h.handler(
        new Request(`https://api.example/functions/v1/sessions/${crypto.randomUUID()}`, {
          headers: { Authorization: `Bearer ${'a'.repeat(40)}` },
        }),
      );

    expect((await probe()).status).toBe(404);
    expect((await probe()).status).toBe(404);
    expect(h.getSessionCalls()).toBe(2);

    const blocked = await probe();
    expect(blocked.status).toBe(429);
    // Crucial: DB was NOT queried on the rate-limited request.
    expect(h.getSessionCalls()).toBe(2);
  });

  it('returns HTTP 413 for metadata JSON bodies over 16 KiB (with and without Content-Length)', async () => {
    const oversized = JSON.stringify({ pad: 'x'.repeat(MAX_JSON_BODY_BYTES + 128) });
    const parsed = await parseOptionalJson(
      new Request('https://api.example/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: oversized,
      }),
    );
    expect(parsed).toEqual({ ok: false, reason: 'too_large' });

    const h = createAtomicQuotaHarness();
    const res = await h.handler(
      new Request('https://api.example/functions/v1/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: oversized,
      }),
    );
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toBe('PAYLOAD_TOO_LARGE');
  });

  it('performs byte-level needle search and chunked UTF-8 validation across chunk boundaries', () => {
    const buf = new Uint8Array([0x00, 0x50, 0x4b, ...new TextEncoder().encode('hello word/ world')]);
    expect(containsAsciiBytes(buf, 'word/')).toBe(true);
    expect(containsAsciiBytes(buf, 'xl/')).toBe(false);

    // 4-byte emoji split across a tiny 5-byte chunk boundary must still validate cleanly.
    const validUtf8 = new TextEncoder().encode('abc😀def');
    expect(isValidUtf8Chunked(validUtf8, 5)).toBe(true);

    // Truncated multi-byte sequence at the end must fail.
    const invalidUtf8 = new Uint8Array([0x61, 0xf0, 0x9f, 0x98]);
    expect(isValidUtf8Chunked(invalidUtf8, 2)).toBe(false);
  });
});

describe('F-03: client IP trust defaults, strict IPv6, and fail-closed IP_HASH_PEPPER', () => {
  it('defaults TRUST_CF_CONNECTING_IP to false and validates IPv4, IPv6, and IPv4-mapped IPv6 strictly', () => {
    const cfReq = new Request('https://api.example/sessions', {
      headers: { 'cf-connecting-ip': '203.0.113.7' },
    });
    expect(resolveClientIp(cfReq)).toBe('unknown');
    expect(resolveClientIp(cfReq, { trustCfConnectingIp: true })).toBe('203.0.113.7');

    // Valid IP literals
    expect(isValidIpLiteral('192.0.2.1')).toBe(true);
    expect(isValidIpLiteral('2001:db8::1')).toBe(true);
    expect(isValidIpLiteral('::1')).toBe(true);
    expect(isValidIpLiteral('::ffff:192.0.2.1')).toBe(true);
    expect(isValidIpLiteral('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe(true);

    // Malformed IP literals previously accepted by loose regex
    expect(isValidIpLiteral(':::::')).toBe(false);
    expect(isValidIpLiteral('a::b::c')).toBe(false);
    expect(isValidIpLiteral('2001:db8:::1')).toBe(false);
    expect(isValidIpLiteral(':2001:db8::1')).toBe(false);
    expect(isValidIpLiteral('gggg::1')).toBe(false);
    expect(isValidIpLiteral('999.0.0.1')).toBe(false);
  });

  it('fails closed with 503 when IP_HASH_PEPPER is missing or under 32 characters', async () => {
    const missing = createAtomicQuotaHarness({ ipHashPepper: '' });
    expect(
      (await missing.handler(new Request('https://api.example/functions/v1/sessions', { method: 'POST' })))
        .status,
    ).toBe(503);

    const short = createAtomicQuotaHarness({ ipHashPepper: 'too-short-pepper' });
    expect(
      (await short.handler(new Request('https://api.example/functions/v1/sessions', { method: 'POST' })))
        .status,
    ).toBe(503);
  });
});

describe('F-04: cleanup orphan grace period on null folder created_at & honest deletion failure', () => {
  it('preserves fresh orphan objects when virtual folder created_at is null and deletes aged ones', async () => {
    const now = new Date('2026-12-25T12:00:00.000Z');
    const freshId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const oldId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const removed: string[] = [];

    const repository: CleanupRepository = {
      expireOverdueSessions: async () => 0,
      claimSessionsForCleanup: async () => [],
      markSessionStorageDeleted: async () => true,
      getSessionLifecycleStates: async () => [],
      purgeExpiredRateLimits: async () => 0,
    };
    const storage: CleanupStorageAdapter = {
      listTopLevelEntries: async () => [
        { name: freshId, isFolder: true, createdAt: null },
        { name: oldId, isFolder: true, createdAt: null },
      ],
      listSessionObjects: async (id) => [`${id}/file.pdf`],
      listSessionObjectEntries: async (id) => [
        {
          path: `${id}/file.pdf`,
          createdAt:
            id === freshId
              ? new Date(now.getTime() - 2 * 60_000).toISOString()
              : new Date(now.getTime() - 20 * 60_000).toISOString(),
        },
      ],
      removeObjects: async (paths) => {
        removed.push(...paths);
      },
    };

    const handler = createCleanupHandler({
      repository,
      storage,
      cleanupSecret: 'cleanup-secret-at-least-32-chars-long-abc123',
      now: () => now,
    });
    const res = await handler(
      new Request('https://api.example/functions/v1/cleanup', {
        method: 'POST',
        headers: { Authorization: 'Bearer cleanup-secret-at-least-32-chars-long-abc123' },
      }),
    );
    expect(res.status).toBe(200);
    expect(removed).toEqual([`${oldId}/file.pdf`]);
  });

  it('reports pending_cleanup instead of false deleted when listSessionObjects fails', async () => {
    const h = createAtomicQuotaHarness({ failListSessionObjects: true });
    const s = await h.pairSession();

    const res = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${s.sessionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${s.receiverSecret}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { file_deleted: boolean; deletion_status: string };
    expect(body.file_deleted).toBe(false);
    expect(body.deletion_status).toBe('pending_cleanup');
  });
});

describe('F-05, F-06, F-07, F-10, F-11: validation, CORS, URL safety, crypto, and routing', () => {
  it('F-05: rejects naive substring OOXML spoof, Unicode RLO filenames, and mismatched stored MIME', () => {
    const fakeOoxml = new Uint8Array([
      0x50,
      0x4b,
      0x03,
      0x04,
      ...new TextEncoder().encode('[Content_Types].xml word/document.xml MZ_payload'),
    ]);
    expect(
      inspectUploadedBytes(
        fakeOoxml,
        'spoof.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        false,
      ).ok,
    ).toBe(false);

    expect(sanitizeAndValidateFilename('report\u202Efdp.txt').ok).toBe(false);
    expect(validateFilename('report\u202Efdp.txt')?.code).toBe('INVALID_FILENAME');
    expect(sanitizeDownloadFilename('a\u202Eb.pdf')).not.toContain('\u202E');

    const validPdf = new TextEncoder().encode('%PDF-1.7\n');
    expect(
      inspectUploadedBytes(validPdf, 'doc.pdf', 'application/pdf', false, 'image/png').ok,
    ).toBe(false);
  });

  it('F-06: fails closed when ALLOWED_ORIGINS is empty or malformed unless dev fallback is enabled', () => {
    expect(parseAllowedOrigins('')).toEqual([]);
    expect(parseAllowedOrigins('not-a-url')).toEqual([]);
    expect(parseAllowedOrigins('', { allowDevFallback: true }).length).toBeGreaterThan(0);
  });

  it('F-07: rejects embedded userinfo URLs and untrusted signed storage URL origins', () => {
    expect(isSafeHttpUrl('https://classroom.google.com@evil.example/login')).toBe(false);
    expect(validateServerTextSubmission('link', 'https://a:b@evil.example/').ok).toBe(false);
    expect(
      validateSignedStorageUrl(
        'https://evil.example/storage/v1/obj.pdf',
        'https://proj.supabase.co',
      ),
    ).toBe(false);
    expect(
      validateSignedStorageUrl(
        'http://proj.supabase.co/storage/v1/obj.pdf',
        'https://proj.supabase.co',
      ),
    ).toBe(false);
    expect(
      validateSignedStorageUrl(
        'https://proj.supabase.co/storage/v1/obj.pdf?token=abc',
        'https://proj.supabase.co',
      ),
    ).toBe(true);
  });

  it('F-10 & F-11: constantTimeEqualHashed works on mismatched lengths and parseSessionsRoute anchors prefix', async () => {
    expect(await constantTimeEqualHashed('short', 'a-much-longer-secret-value-123456')).toBe(false);
    expect(await constantTimeEqualHashed('same-secret', 'same-secret')).toBe(true);
    expect(parseSessionsRoute('POST', '/foo/sessions/code').kind).toBe('not_found');
    expect(parseSessionsRoute('POST', '/sessions-extra').kind).toBe('not_found');
    expect(parseSessionsRoute('POST', '/functions/v1/sessions/code').kind).toBe('create_code');
    expect(vi.isFakeTimers()).toBe(false);
  });
});
