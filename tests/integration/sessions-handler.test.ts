import { describe, expect, it } from 'vitest';
import { constantTimeEqual, sha256Hex } from '../../supabase/functions/sessions/crypto.ts';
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
  TransitionPayload,
  TransitionResult,
} from '../../supabase/functions/sessions/types.ts';

function createInMemoryRepository(now: () => Date): {
  repo: SessionRepository;
  store: Map<string, SessionRecord>;
} {
  const store = new Map<string, SessionRecord>();

  const repo: SessionRepository = {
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
        created_at: now().toISOString(),
        expires_at: input.expires_at,
      };
      store.set(record.id, record);
      return record;
    },

    async getSessionById(sessionId: string): Promise<SessionRecord | null> {
      return store.get(sessionId) ?? null;
    },

    async joinSession(
      sessionId: string,
      joinHash: string,
      senderHash: string,
    ): Promise<JoinSessionResult> {
      const record = store.get(sessionId);
      if (!record) {
        return { ok: false, error_code: 'SESSION_NOT_FOUND', match_number: null, expires_at: null };
      }
      if (record.status === 'expired') {
        return {
          ok: false,
          error_code: 'SESSION_EXPIRED',
          match_number: null,
          expires_at: record.expires_at,
        };
      }
      if (record.status === 'cancelled') {
        return {
          ok: false,
          error_code: 'SESSION_CANCELLED',
          match_number: null,
          expires_at: record.expires_at,
        };
      }
      if (record.status === 'done') {
        return {
          ok: false,
          error_code: 'SESSION_CLOSED',
          match_number: null,
          expires_at: record.expires_at,
        };
      }
      if (new Date(record.expires_at).getTime() <= now().getTime()) {
        store.set(sessionId, { ...record, status: 'expired', join_hash: null });
        return {
          ok: false,
          error_code: 'SESSION_EXPIRED',
          match_number: null,
          expires_at: record.expires_at,
        };
      }
      if (record.status !== 'waiting') {
        return {
          ok: false,
          error_code: 'SESSION_ALREADY_JOINED',
          match_number: null,
          expires_at: record.expires_at,
        };
      }
      if (!record.join_hash || !constantTimeEqual(record.join_hash, joinHash)) {
        return {
          ok: false,
          error_code: 'INVALID_JOIN_TOKEN',
          match_number: null,
          expires_at: null,
        };
      }

      store.set(sessionId, {
        ...record,
        status: 'joined',
        sender_hash: senderHash,
        join_hash: null, // Invalidate join token on successful join
      });
      return {
        ok: true,
        error_code: null,
        match_number: record.match_number,
        expires_at: record.expires_at,
      };
    },

    async transitionSession(
      sessionId: string,
      actorRole: SessionRole,
      actorHash: string,
      targetStatus: 'cancelled' | 'done' | 'uploading' | 'ready',
      _payload?: TransitionPayload,
    ): Promise<TransitionResult> {
      const record = store.get(sessionId);
      if (!record) {
        return {
          ok: false,
          error_code: 'SESSION_NOT_FOUND',
          previous_status: null,
          new_status: null,
          previous_file_path: null,
          expires_at: null,
        };
      }
      const authorized =
        actorRole === 'receiver'
          ? record.receiver_hash !== null && constantTimeEqual(record.receiver_hash, actorHash)
          : record.sender_hash !== null && constantTimeEqual(record.sender_hash, actorHash);
      if (!authorized) {
        return {
          ok: false,
          error_code: 'FORBIDDEN',
          previous_status: record.status,
          new_status: record.status,
          previous_file_path: null,
          expires_at: record.expires_at,
        };
      }
      if (targetStatus === 'cancelled' && actorRole === 'sender' && record.status === 'ready') {
        return {
          ok: false,
          error_code: 'INVALID_TRANSITION',
          previous_status: record.status,
          new_status: record.status,
          previous_file_path: null,
          expires_at: record.expires_at,
        };
      }
      if (targetStatus === 'done' && (actorRole !== 'receiver' || record.status !== 'ready')) {
        return {
          ok: false,
          error_code: 'INVALID_TRANSITION',
          previous_status: record.status,
          new_status: record.status,
          previous_file_path: null,
          expires_at: record.expires_at,
        };
      }
      store.set(sessionId, {
        ...record,
        status: targetStatus,
        join_hash: null,
      });
      return {
        ok: true,
        error_code: null,
        previous_status: record.status,
        new_status: targetStatus,
        previous_file_path: record.file_path,
        expires_at: record.expires_at,
      };
    },

    async expireSessionIfOverdue(sessionId: string): Promise<SessionRecord | null> {
      const record = store.get(sessionId);
      if (!record) return null;
      if (
        ['waiting', 'joined', 'uploading', 'ready'].includes(record.status) &&
        new Date(record.expires_at).getTime() <= now().getTime()
      ) {
        const updated: SessionRecord = { ...record, status: 'expired', join_hash: null };
        store.set(sessionId, updated);
        return updated;
      }
      return null;
    },

    async markStorageDeleted(): Promise<boolean> {
      return true;
    },

    async getActiveStorageBytes(): Promise<number> {
      return 0;
    },

    async countActiveSessions(): Promise<number> {
      return 0;
    },

    async checkRateLimit(): Promise<RateLimitResult> {
      return { allowed: true, current_count: 1, limit_max: 10, retry_after_seconds: 600 };
    },
  };

  return { repo, store };
}

function createNoopStorage(): StorageAdapter {
  return {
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
}

function setup() {
  let currentTime = new Date('2026-12-25T10:00:00.000Z');
  const { repo, store } = createInMemoryRepository(() => currentTime);
  const allowedOrigins = parseAllowedOrigins('https://filedrop.example,http://localhost:5173');
  const handler = createSessionsHandler({
    repository: repo,
    storage: createNoopStorage(),
    allowedOrigins,
    ipHashPepper: 'test-ip-hash-pepper-at-least-32-chars-long-001',
    trustedProxy: { trustCfConnectingIp: true },
    now: () => currentTime,
  });

  const advanceMs = (ms: number) => {
    currentTime = new Date(currentTime.getTime() + ms);
  };

  return { handler, store, advanceMs };
}

async function createSession(handler: ReturnType<typeof createSessionsHandler>) {
  const res = await handler(
    new Request('http://127.0.0.1:54321/functions/v1/sessions', {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173' },
    }),
  );
  const body = (await res.json()) as {
    id: string;
    receiver_secret: string;
    join_token: string;
    match_number: number;
    status: string;
    expires_at: string;
  };
  return { res, body };
}

describe('sessions Edge Function handler', () => {
  it('creates a session with hashed-only storage, 256-bit secrets, 2-digit match, and 10m expiry', async () => {
    const { handler, store } = setup();
    const { res, body } = await createSession(handler);

    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(body.receiver_secret.length).toBeGreaterThanOrEqual(43);
    expect(body.join_token.length).toBeGreaterThanOrEqual(43);
    expect(body.match_number).toBeGreaterThanOrEqual(0);
    expect(body.match_number).toBeLessThanOrEqual(99);
    expect(body.status).toBe('waiting');
    expect(body.expires_at).toBe('2026-12-25T10:10:00.000Z');

    const stored = store.get(body.id);
    expect(stored).toBeDefined();
    expect(stored?.receiver_hash).toBe(await sha256Hex(body.receiver_secret));
    expect(stored?.join_hash).toBe(await sha256Hex(body.join_token));
    expect(stored?.receiver_hash).not.toBe(body.receiver_secret);
    expect(stored?.join_hash).not.toBe(body.join_token);
  });

  it('rejects invalid join tokens and malformed authorization headers', async () => {
    const { handler } = setup();
    const { body } = await createSession(handler);

    const missingRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
        method: 'POST',
      }),
    );
    expect(missingRes.status).toBe(401);
    expect((await missingRes.json()) as { error: string }).toMatchObject({
      error: 'MISSING_AUTHORIZATION',
    });

    const badTokenRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-token-value-123456789012345678901234567890' },
      }),
    );
    expect(badTokenRes.status).toBe(401);
    expect((await badTokenRes.json()) as { error: string }).toMatchObject({
      error: 'INVALID_JOIN_TOKEN',
    });
  });

  it('rejects expired sessions on join and status', async () => {
    const { handler, advanceMs } = setup();
    const { body } = await createSession(handler);

    advanceMs(10 * 60 * 1000 + 1);

    const joinRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${body.join_token}` },
      }),
    );
    expect(joinRes.status).toBe(410);
    expect((await joinRes.json()) as { error: string }).toMatchObject({
      error: 'SESSION_EXPIRED',
    });

    const statusRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}`, {
        headers: { Authorization: `Bearer ${body.receiver_secret}` },
      }),
    );
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()) as { status: string }).toMatchObject({ status: 'expired' });
  });

  it('allows only one phone to join, invalidates join_hash, and rejects duplicate/simultaneous joins', async () => {
    const { handler, store } = setup();
    const { body } = await createSession(handler);

    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        handler(
          new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${body.join_token}` },
          }),
        ),
      ),
    );

    const statuses = attempts.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(4);

    // Join token hash is explicitly wiped after join
    expect(store.get(body.id)?.join_hash).toBeNull();

    // Late duplicate join is also refused
    const duplicate = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${body.join_token}` },
      }),
    );
    expect(duplicate.status).toBe(409);
  });

  it('returns role-specific status without exposing secrets or hashes', async () => {
    const { handler } = setup();
    const { body } = await createSession(handler);

    const joinRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${body.join_token}` },
      }),
    );
    const joined = (await joinRes.json()) as { sender_secret: string };

    const receiverRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}`, {
        headers: { Authorization: `Bearer ${body.receiver_secret}` },
      }),
    );
    const receiverJson = (await receiverRes.json()) as Record<string, unknown>;
    expect(receiverRes.status).toBe(200);
    expect(receiverJson['role']).toBe('receiver');
    expect(receiverJson['phone_connected']).toBe(true);
    expect(receiverJson['receiver_secret']).toBeUndefined();
    expect(receiverJson['join_token']).toBeUndefined();
    expect(receiverJson['receiver_hash']).toBeUndefined();
    expect(receiverJson['sender_hash']).toBeUndefined();

    const senderRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}`, {
        headers: { Authorization: `Bearer ${joined.sender_secret}` },
      }),
    );
    const senderJson = (await senderRes.json()) as Record<string, unknown>;
    expect(senderRes.status).toBe(200);
    expect(senderJson['role']).toBe('sender');
    expect(senderJson['can_download']).toBe(false);
    expect(senderJson['receiver_hash']).toBeUndefined();
  });

  it('prevents wrong secrets and cross-session token reuse', async () => {
    const { handler } = setup();
    const s1 = await createSession(handler);
    const s2 = await createSession(handler);

    const crossRead = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${s2.body.id}`, {
        headers: { Authorization: `Bearer ${s1.body.receiver_secret}` },
      }),
    );
    expect(crossRead.status).toBe(401);

    const crossCancel = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${s2.body.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${s1.body.receiver_secret}` },
      }),
    );
    expect(crossCancel.status).toBe(401);
  });

  it('handles authorized, unauthorized, and repeated cancellation safely', async () => {
    const { handler } = setup();
    const { body } = await createSession(handler);

    const unauthCancel = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}`, {
        method: 'DELETE',
      }),
    );
    expect(unauthCancel.status).toBe(401);

    const firstCancel = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${body.receiver_secret}` },
      }),
    );
    expect(firstCancel.status).toBe(200);
    expect((await firstCancel.json()) as { status: string; already_closed: boolean }).toMatchObject(
      { status: 'cancelled', already_closed: false },
    );

    const repeatCancel = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${body.receiver_secret}` },
      }),
    );
    expect(repeatCancel.status).toBe(200);
    expect(
      (await repeatCancel.json()) as { status: string; already_closed: boolean },
    ).toMatchObject({ status: 'cancelled', already_closed: true });

    // Cancelled session cannot accept a join
    const joinCancelled = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${body.join_token}` },
      }),
    );
    expect(joinCancelled.status).toBe(409);
  });

  it('rejects sender cancelling a ready session (invalid state transition)', async () => {
    const { handler, store } = setup();
    const { body } = await createSession(handler);
    const joinRes = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}/join`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${body.join_token}` },
      }),
    );
    const { sender_secret } = (await joinRes.json()) as { sender_secret: string };

    const record = store.get(body.id);
    if (record) {
      store.set(body.id, {
        ...record,
        status: 'ready',
        file_path: `${body.id}/22222222-2222-2222-2222-222222222222`,
        file_name: 'lab.pdf',
        file_size: 1024,
        mime_type: 'application/pdf',
      });
    }

    const senderCancelReady = await handler(
      new Request(`http://127.0.0.1:54321/functions/v1/sessions/${body.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${sender_secret}` },
      }),
    );
    expect(senderCancelReady.status).toBe(409);
    expect((await senderCancelReady.json()) as { error: string }).toMatchObject({
      error: 'INVALID_TRANSITION',
    });
  });

  it('rejects malformed JSON and enforces strict CORS origin checks', async () => {
    const { handler } = setup();

    const malformed = await handler(
      new Request('http://127.0.0.1:54321/functions/v1/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      }),
    );
    expect(malformed.status).toBe(400);
    expect((await malformed.json()) as { error: string }).toMatchObject({
      error: 'MALFORMED_JSON',
    });

    const badOrigin = await handler(
      new Request('http://127.0.0.1:54321/functions/v1/sessions', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
    );
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get('access-control-allow-origin')).toBeNull();

    const okPreflight = await handler(
      new Request('http://127.0.0.1:54321/functions/v1/sessions', {
        method: 'OPTIONS',
        headers: { Origin: 'https://filedrop.example' },
      }),
    );
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get('access-control-allow-origin')).toBe('https://filedrop.example');
    expect(okPreflight.headers.get('vary')).toBe('Origin');
  });
});
