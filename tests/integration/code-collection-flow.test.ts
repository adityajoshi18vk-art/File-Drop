import { describe, expect, it } from 'vitest';
import {
  constantTimeEqual,
  generateCollectionCode,
  hmacSha256Hex,
} from '../../supabase/functions/sessions/crypto.ts';
import { parseAllowedOrigins } from '../../supabase/functions/sessions/cors.ts';
import { createSessionsHandler } from '../../supabase/functions/sessions/handler.ts';
import {
  CodeHashConflictError,
  type ClaimCodeResult,
  type CreateCodeSessionInput,
  type CreateSessionInput,
  type DecideClaimResult,
  type JoinSessionResult,
  type RateLimitResult,
  type SessionRecord,
  type SessionRepository,
  type SessionRole,
  type SetCodeResult,
  type StorageAdapter,
  type TransitionPayload,
  type TransitionResult,
} from '../../supabase/functions/sessions/types.ts';

const VALID_HMAC_KEY = 'code-hmac-test-key-at-least-32-bytes-long-abc123';
const VALID_PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');

interface MutableRow {
  id: string;
  flow_type: 'qr' | 'code';
  receiver_hash: string | null;
  join_hash: string | null;
  sender_hash: string | null;
  code_hash: string | null;
  claim_receiver_hash: string | null;
  claim_expires_at: string | null;
  code_issued_at: string | null;
  match_number: number;
  status: SessionRecord['status'];
  file_path: string | null;
  file_name: string | null;
  file_size: number | null;
  mime_type: string | null;
  text_body: string | null;
  text_kind: 'plain' | 'link' | 'code' | null;
  created_at: string;
  expires_at: string;
}

function createCodeHarness(options?: {
  codeHmacKey?: string | undefined;
  failCodeCollisions?: number;
  throwNonUniqueOnSetCode?: boolean;
  failStorageRemove?: boolean;
  codeAttemptsRateLimitPer10m?: number;
}) {
  let now = new Date('2026-12-25T12:00:00.000Z');
  let collisionsRemaining = options?.failCodeCollisions ?? 0;
  let setCodeCalls = 0;

  const sessions = new Map<string, MutableRow>();
  const objects = new Map<string, Uint8Array>();
  const rateCounts = new Map<string, number>();

  const repository: SessionRepository = {
    async createSession(input: CreateSessionInput): Promise<SessionRecord> {
      const row: MutableRow = {
        id: input.id,
        flow_type: 'qr',
        receiver_hash: input.receiver_hash,
        join_hash: input.join_hash,
        sender_hash: null,
        code_hash: null,
        claim_receiver_hash: null,
        claim_expires_at: null,
        code_issued_at: null,
        match_number: input.match_number,
        status: 'waiting',
        file_path: null,
        file_name: null,
        file_size: null,
        mime_type: null,
        text_body: null,
        text_kind: null,
        created_at: now.toISOString(),
        expires_at: input.expires_at,
      };
      sessions.set(row.id, row);
      return { ...row };
    },

    async createCodeSession(input: CreateCodeSessionInput): Promise<SessionRecord> {
      const row: MutableRow = {
        id: input.id,
        flow_type: 'code',
        receiver_hash: null,
        join_hash: null,
        sender_hash: input.sender_hash,
        code_hash: null,
        claim_receiver_hash: null,
        claim_expires_at: null,
        code_issued_at: null,
        match_number: input.match_number,
        status: 'joined',
        file_path: null,
        file_name: null,
        file_size: null,
        mime_type: null,
        text_body: null,
        text_kind: null,
        created_at: now.toISOString(),
        expires_at: input.expires_at,
      };
      sessions.set(row.id, row);
      return { ...row };
    },

    async getSessionById(id: string): Promise<SessionRecord | null> {
      const row = sessions.get(id);
      return row ? { ...row } : null;
    },

    async joinSession(): Promise<JoinSessionResult> {
      return { ok: false, error_code: 'SESSION_NOT_FOUND', match_number: null, expires_at: null };
    },

    async setCollectionCode(
      sessionId: string,
      senderHash: string,
      codeHash: string,
      expiresAt: string,
    ): Promise<SetCodeResult> {
      setCodeCalls += 1;
      if (options?.throwNonUniqueOnSetCode) {
        throw new Error('Synthetic non-unique DB outage');
      }
      if (collisionsRemaining > 0) {
        collisionsRemaining -= 1;
        throw new CodeHashConflictError();
      }
      const row = sessions.get(sessionId);
      if (!row || !row.sender_hash || !constantTimeEqual(row.sender_hash, senderHash)) {
        return { ok: false, error_code: 'FORBIDDEN', expires_at: null };
      }
      row.code_hash = codeHash;
      row.code_issued_at = now.toISOString();
      row.expires_at = expiresAt;
      return { ok: true, error_code: null, expires_at: expiresAt };
    },

    async claimCodeSession(
      codeHash: string,
      claimReceiverHash: string,
      approvalWindowSeconds: number,
    ): Promise<ClaimCodeResult> {
      for (const row of sessions.values()) {
        if (
          row.flow_type === 'code' &&
          row.status === 'ready' &&
          row.code_hash === codeHash &&
          row.receiver_hash === null
        ) {
          if (Date.parse(row.expires_at) <= now.getTime()) {
            row.status = 'expired';
            row.code_hash = null;
            row.text_body = null;
            return {
              ok: false,
              error_code: 'INVALID_OR_EXPIRED_CODE',
              id: null,
              match_number: null,
              claim_expires_at: null,
              expires_at: null,
            };
          }
          const claimExpires = new Date(
            Math.min(now.getTime() + approvalWindowSeconds * 1000, Date.parse(row.expires_at)),
          ).toISOString();
          row.status = 'awaiting_approval';
          row.code_hash = null;
          row.claim_receiver_hash = claimReceiverHash;
          row.claim_expires_at = claimExpires;
          return {
            ok: true,
            error_code: null,
            id: row.id,
            match_number: row.match_number,
            claim_expires_at: claimExpires,
            expires_at: row.expires_at,
          };
        }
      }
      return {
        ok: false,
        error_code: 'INVALID_OR_EXPIRED_CODE',
        id: null,
        match_number: null,
        claim_expires_at: null,
        expires_at: null,
      };
    },

    async decideCodeClaim(
      sessionId: string,
      senderHash: string,
      decision: 'approve' | 'reject',
    ): Promise<DecideClaimResult> {
      const row = sessions.get(sessionId);
      if (!row) {
        return {
          ok: false,
          error_code: 'SESSION_NOT_FOUND',
          new_status: null,
          previous_file_path: null,
          expires_at: null,
        };
      }
      if (!row.sender_hash || !constantTimeEqual(row.sender_hash, senderHash)) {
        return {
          ok: false,
          error_code: 'FORBIDDEN',
          new_status: row.status,
          previous_file_path: null,
          expires_at: row.expires_at,
        };
      }
      if (row.status !== 'awaiting_approval') {
        return {
          ok: false,
          error_code: 'INVALID_TRANSITION',
          new_status: row.status,
          previous_file_path: null,
          expires_at: row.expires_at,
        };
      }
      if (
        Date.parse(row.expires_at) <= now.getTime() ||
        (row.claim_expires_at && Date.parse(row.claim_expires_at) <= now.getTime())
      ) {
        const prevPath = row.file_path;
        row.status = 'expired';
        row.code_hash = null;
        row.claim_receiver_hash = null;
        row.claim_expires_at = null;
        row.text_body = null;
        return {
          ok: false,
          error_code: 'CLAIM_EXPIRED',
          new_status: 'expired',
          previous_file_path: prevPath,
          expires_at: row.expires_at,
        };
      }
      if (decision === 'approve') {
        row.receiver_hash = row.claim_receiver_hash;
        row.claim_receiver_hash = null;
        row.claim_expires_at = null;
        row.status = 'ready';
        return {
          ok: true,
          error_code: null,
          new_status: 'ready',
          previous_file_path: null,
          expires_at: row.expires_at,
        };
      }
      const prevPath = row.file_path;
      row.status = 'cancelled';
      row.code_hash = null;
      row.claim_receiver_hash = null;
      row.claim_expires_at = null;
      row.text_body = null;
      return {
        ok: true,
        error_code: null,
        new_status: 'cancelled',
        previous_file_path: prevPath,
        expires_at: row.expires_at,
      };
    },

    async transitionSession(
      sessionId: string,
      _role: SessionRole,
      _hash: string,
      targetStatus: 'cancelled' | 'done' | 'uploading' | 'ready',
      payload?: TransitionPayload,
    ): Promise<TransitionResult> {
      const row = sessions.get(sessionId);
      if (!row) {
        return {
          ok: false,
          error_code: 'SESSION_NOT_FOUND',
          previous_status: null,
          new_status: null,
          previous_file_path: null,
          expires_at: null,
        };
      }
      const prevStatus = row.status;
      const prevPath = row.file_path;
      row.status = targetStatus;
      if (payload?.file_path !== undefined) row.file_path = payload.file_path;
      if (payload?.file_name !== undefined) row.file_name = payload.file_name;
      if (payload?.file_size !== undefined) row.file_size = payload.file_size;
      if (payload?.mime_type !== undefined) row.mime_type = payload.mime_type;
      return {
        ok: true,
        error_code: null,
        previous_status: prevStatus,
        new_status: targetStatus,
        previous_file_path: prevPath,
        expires_at: row.expires_at,
      };
    },

    async expireSessionIfOverdue(sessionId: string) {
      const row = sessions.get(sessionId);
      if (!row) return null;
      row.status = 'expired';
      row.code_hash = null;
      row.claim_receiver_hash = null;
      row.claim_expires_at = null;
      return { ...row };
    },

    async markStorageDeleted(sessionId: string) {
      const row = sessions.get(sessionId);
      if (!row) return false;
      row.file_path = null;
      row.file_name = null;
      row.file_size = null;
      row.mime_type = null;
      row.text_body = null;
      row.code_hash = null;
      row.claim_receiver_hash = null;
      row.claim_expires_at = null;
      return true;
    },

    async getActiveStorageBytes() {
      return 0;
    },

    async countActiveSessions() {
      return 0;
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
      objects.set(path, VALID_PDF);
      return { uploadUrl: `https://storage.local/up/${path}`, expiresInSeconds: 120 };
    },
    async createSignedDownloadUrl(path: string) {
      return `https://storage.local/dl/${path}?token=60s`;
    },
    async getObjectMetadata(path: string) {
      const bytes = objects.get(path);
      return bytes ? { path, size: bytes.byteLength, mimeType: 'application/pdf' } : null;
    },
    async downloadObjectBytes(path: string) {
      return objects.get(path) ?? null;
    },
    async removeObjects(paths: readonly string[]) {
      if (options?.failStorageRemove) {
        throw new Error('Synthetic storage deletion failure');
      }
      for (const path of paths) objects.delete(path);
    },
    async listSessionObjects(sessionId: string) {
      return Array.from(objects.keys()).filter((k) => k.startsWith(`${sessionId}/`));
    },
  };

  const handler = createSessionsHandler({
    repository,
    storage,
    allowedOrigins: parseAllowedOrigins('https://filedrop.example'),
    codeHmacKey: options && 'codeHmacKey' in options ? options.codeHmacKey : VALID_HMAC_KEY,
    ipHashPepper: 'test-ip-hash-pepper-at-least-32-chars-long-003',
    trustedProxy: { trustCfConnectingIp: true },
    codeAttemptsRateLimitPer10m: options?.codeAttemptsRateLimitPer10m ?? 10,
    now: () => now,
  });

  async function uploadAndGetCode() {
    const createRes = await handler(
      new Request('https://api.example/functions/v1/sessions/code', { method: 'POST' }),
    );
    const created = (await createRes.json()) as { id: string; sender_secret: string };

    await handler(
      new Request(`https://api.example/functions/v1/sessions/${created.id}/upload-url`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${created.sender_secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          file_name: 'lab.pdf',
          file_size: VALID_PDF.byteLength,
          mime_type: 'application/pdf',
        }),
      }),
    );

    const compRes = await handler(
      new Request(`https://api.example/functions/v1/sessions/${created.id}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.sender_secret}` },
      }),
    );
    const completed = (await compRes.json()) as {
      status: string;
      collection_code: string;
      expires_at: string;
    };
    return {
      sessionId: created.id,
      senderSecret: created.sender_secret,
      code: completed.collection_code,
      compStatus: compRes.status,
      compBody: completed,
    };
  }

  return {
    handler,
    sessions,
    objects,
    uploadAndGetCode,
    getSetCodeCalls: () => setCodeCalls,
    advanceMs: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

describe('Upload First, Collect Later (6-digit code + phone approval)', () => {
  it('generates 6-digit codes, stores only keyed HMAC, and fails closed without CODE_HMAC_KEY', async () => {
    expect(generateCollectionCode()).toMatch(/^\d{6}$/);

    const missingKey = createCodeHarness({ codeHmacKey: undefined });
    const res = await missingKey.handler(
      new Request('https://api.example/functions/v1/sessions/code', { method: 'POST' }),
    );
    expect(res.status).toBe(503);

    const h = createCodeHarness();
    const { sessionId, code } = await h.uploadAndGetCode();
    expect(code).toMatch(/^\d{6}$/);
    const row = h.sessions.get(sessionId);
    expect(row?.code_hash).toBe(await hmacSha256Hex(VALID_HMAC_KEY, code));
    expect(row?.code_hash).not.toBe(code);
  });

  it('completes full transfer only after explicit approval and blocks pre-approval access', async () => {
    const h = createCodeHarness();
    const { sessionId, senderSecret, code } = await h.uploadAndGetCode();

    const claimRes = await h.handler(
      new Request('https://api.example/functions/v1/sessions/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      }),
    );
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as { receiver_secret: string; status: string };
    expect(claimed.status).toBe('awaiting_approval');

    // Pending PC CANNOT see file metadata or download before approval
    const pendingStatus = (await (
      await h.handler(
        new Request(`https://api.example/functions/v1/sessions/${sessionId}`, {
          headers: { Authorization: `Bearer ${claimed.receiver_secret}` },
        }),
      )
    ).json()) as { status: string; can_download: boolean; file: unknown };
    expect(pendingStatus.status).toBe('awaiting_approval');
    expect(pendingStatus.can_download).toBe(false);
    expect(pendingStatus.file).toBeNull();

    const prematureDl = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/download-url`, {
        headers: { Authorization: `Bearer ${claimed.receiver_secret}` },
      }),
    );
    expect(prematureDl.status).toBe(401);

    // Phone approves claim -> download unlocks
    const approveRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${senderSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    expect(approveRes.status).toBe(200);

    // Approval replay rejected
    const replay = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${senderSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    expect(replay.status).toBe(409);

    const dlRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/download-url`, {
        headers: { Authorization: `Bearer ${claimed.receiver_secret}` },
      }),
    );
    expect(dlRes.status).toBe(200);
  });

  it('prevents simultaneous claims, returns uniform errors, and rate-limits repeated guesses', async () => {
    const h = createCodeHarness({ codeAttemptsRateLimitPer10m: 10 });
    const { code } = await h.uploadAndGetCode();

    const claims = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        h.handler(
          new Request('https://api.example/functions/v1/sessions/claim', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'cf-connecting-ip': `198.51.100.${i + 1}`,
            },
            body: JSON.stringify({ code }),
          }),
        ),
      ),
    );
    expect(claims.filter((r) => r.status === 200)).toHaveLength(1);
    expect(claims.filter((r) => r.status === 404)).toHaveLength(4);

    // Repeated wrong guesses from one IP hit 429 on attempt 11
    let lastStatus = 0;
    for (let i = 0; i < 11; i += 1) {
      const res = await h.handler(
        new Request('https://api.example/functions/v1/sessions/claim', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'cf-connecting-ip': '203.0.113.99',
          },
          body: JSON.stringify({ code: '000000' }),
        }),
      );
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(429);
  });

  it('handles reject (cancels & deletes immediately), partial storage failure, and 2-min timeout', async () => {
    const h1 = createCodeHarness();
    const s1 = await h1.uploadAndGetCode();
    const c1 = (await (
      await h1.handler(
        new Request('https://api.example/functions/v1/sessions/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: s1.code }),
        }),
      )
    ).json()) as { receiver_secret: string };

    const rejRes = await h1.handler(
      new Request(`https://api.example/functions/v1/sessions/${s1.sessionId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s1.senderSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'reject' }),
      }),
    );
    expect(rejRes.status).toBe(200);
    expect((await rejRes.json()) as { status: string; file_deleted: boolean }).toMatchObject({
      status: 'cancelled',
      file_deleted: true,
    });
    expect(h1.objects.size).toBe(0);
    expect(
      (
        await h1.handler(
          new Request(`https://api.example/functions/v1/sessions/${s1.sessionId}/download-url`, {
            headers: { Authorization: `Bearer ${c1.receiver_secret}` },
          }),
        )
      ).status,
    ).toBe(401);

    // Partial storage deletion failure marks pending_cleanup honestly
    const h2 = createCodeHarness({ failStorageRemove: true });
    const s2 = await h2.uploadAndGetCode();
    await h2.handler(
      new Request('https://api.example/functions/v1/sessions/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: s2.code }),
      }),
    );
    const rejFail = await h2.handler(
      new Request(`https://api.example/functions/v1/sessions/${s2.sessionId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s2.senderSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'reject' }),
      }),
    );
    expect((await rejFail.json()) as { deletion_status: string }).toMatchObject({
      deletion_status: 'pending_cleanup',
    });

    // 2-minute approval timeout expires and deletes object
    const h3 = createCodeHarness();
    const s3 = await h3.uploadAndGetCode();
    await h3.handler(
      new Request('https://api.example/functions/v1/sessions/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: s3.code }),
      }),
    );
    h3.advanceMs(2 * 60 * 1000 + 1);
    const lateApprove = await h3.handler(
      new Request(`https://api.example/functions/v1/sessions/${s3.sessionId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s3.senderSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    expect(lateApprove.status).toBe(410);
    expect(h3.objects.size).toBe(0);
  });

  it('retries up to 5 times strictly on code unique conflict and fails 503 after 5 collisions', async () => {
    const succeedsOn5 = createCodeHarness({ failCodeCollisions: 4 });
    const ok = await succeedsOn5.uploadAndGetCode();
    expect(ok.compStatus).toBe(200);
    expect(succeedsOn5.getSetCodeCalls()).toBe(5);

    const exhausted = createCodeHarness({ failCodeCollisions: 5 });
    const fail = await exhausted.uploadAndGetCode();
    expect(fail.compStatus).toBe(503);
    expect(exhausted.getSetCodeCalls()).toBe(5);

    const nonUnique = createCodeHarness({ throwNonUniqueOnSetCode: true });
    const err = await nonUnique.uploadAndGetCode();
    expect(err.compStatus).toBe(500);
    expect(nonUnique.getSetCodeCalls()).toBe(1);
  });

  it('finalizes code-flow text and file sessions atomically without entering invalid intermediate ready state', async () => {
    const now = new Date('2026-12-25T12:00:00.000Z');
    const sessions = new Map<string, MutableRow>();
    const objects = new Map<string, Uint8Array>();
    const rateCounts = new Map<string, number>();
    let collisions = 2;

    const assertStrictReadyConstraint = (row: MutableRow) => {
      if (row.flow_type === 'code' && row.status === 'ready') {
        const validPending =
          row.code_hash !== null && row.receiver_hash === null && row.code_issued_at !== null;
        const validApproved = row.code_hash === null && row.receiver_hash !== null;
        if (!validPending && !validApproved) {
          throw new Error('CHECK constraint violation: sessions_state_requirements');
        }
      }
    };

    const strictRepo: SessionRepository = {
      async createSession() {
        throw new Error('unused');
      },
      async createCodeSession(input) {
        const row: MutableRow = {
          id: input.id,
          flow_type: 'code',
          receiver_hash: null,
          join_hash: null,
          sender_hash: input.sender_hash,
          code_hash: null,
          claim_receiver_hash: null,
          claim_expires_at: null,
          code_issued_at: null,
          match_number: input.match_number,
          status: 'joined',
          file_path: null,
          file_name: null,
          file_size: null,
          mime_type: null,
          text_body: null,
          text_kind: null,
          created_at: now.toISOString(),
          expires_at: input.expires_at,
        };
        sessions.set(row.id, row);
        return { ...row };
      },
      async getSessionById(id) {
        const r = sessions.get(id);
        return r ? { ...r } : null;
      },
      async joinSession() {
        return { ok: false, error_code: 'SESSION_NOT_FOUND', match_number: null, expires_at: null };
      },
      async finalizeCodeTextSession(sessionId, senderHash, textBody, textKind, codeHash, expiresAt) {
        if (collisions > 0) {
          collisions -= 1;
          throw new CodeHashConflictError();
        }
        const row = sessions.get(sessionId);
        if (!row || !row.sender_hash || !constantTimeEqual(row.sender_hash, senderHash)) {
          return { ok: false, error_code: 'FORBIDDEN', expires_at: null };
        }
        if (row.status !== 'joined') {
          return { ok: false, error_code: 'INVALID_TRANSITION', expires_at: row.expires_at };
        }
        row.status = 'ready';
        row.text_body = textBody;
        row.text_kind = textKind;
        row.code_hash = codeHash;
        row.code_issued_at = now.toISOString();
        row.expires_at = expiresAt;
        assertStrictReadyConstraint(row);
        return { ok: true, error_code: null, expires_at: expiresAt };
      },
      async finalizeCodeFileSession(sessionId, senderHash, fileSize, mimeType, codeHash, expiresAt) {
        const row = sessions.get(sessionId);
        if (!row || !row.sender_hash || !constantTimeEqual(row.sender_hash, senderHash)) {
          return { ok: false, error_code: 'FORBIDDEN', expires_at: null };
        }
        if (row.status !== 'uploading') {
          return { ok: false, error_code: 'INVALID_TRANSITION', expires_at: row.expires_at };
        }
        row.status = 'ready';
        row.file_size = fileSize;
        row.mime_type = mimeType;
        row.code_hash = codeHash;
        row.code_issued_at = now.toISOString();
        row.expires_at = expiresAt;
        assertStrictReadyConstraint(row);
        return { ok: true, error_code: null, previous_file_path: row.file_path, expires_at: expiresAt };
      },
      async claimCodeSession() {
        return {
          ok: false,
          error_code: 'INVALID_OR_EXPIRED_CODE',
          id: null,
          match_number: null,
          claim_expires_at: null,
          expires_at: null,
        };
      },
      async decideCodeClaim() {
        return {
          ok: false,
          error_code: 'INVALID_TRANSITION',
          new_status: null,
          previous_file_path: null,
          expires_at: null,
        };
      },
      async transitionSession(_id, _role, _hash, target, payload) {
        if (target === 'ready') {
          throw new Error('Must NOT call transitionSession(ready) for code-flow atomic finalization');
        }
        const row = sessions.get(_id);
        if (!row) {
          return {
            ok: false,
            error_code: 'SESSION_NOT_FOUND',
            previous_status: null,
            new_status: null,
            previous_file_path: null,
            expires_at: null,
          };
        }
        const prev = row.status;
        row.status = target;
        if (target === 'uploading') {
          row.file_path = payload?.file_path ?? `${_id}/obj-1`;
          row.file_name = payload?.file_name ?? 'lab.pdf';
          row.file_size = payload?.file_size ?? VALID_PDF.byteLength;
          row.mime_type = payload?.mime_type ?? 'application/pdf';
        }
        return {
          ok: true,
          error_code: null,
          previous_status: prev,
          new_status: target,
          previous_file_path: null,
          expires_at: row.expires_at,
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
        return 0;
      },
      async checkRateLimit(k, limit) {
        const next = (rateCounts.get(k) ?? 0) + 1;
        rateCounts.set(k, next);
        return { allowed: next <= limit, current_count: next, limit_max: limit, retry_after_seconds: 60 };
      },
    };

    const strictStorage: StorageAdapter = {
      async createSignedUploadUrl(path) {
        objects.set(path, VALID_PDF);
        return { uploadUrl: `https://storage.local/${path}`, expiresInSeconds: 120 };
      },
      async createSignedDownloadUrl(path) {
        return `https://storage.local/${path}`;
      },
      async getObjectMetadata(path) {
        const b = objects.get(path);
        return b ? { path, size: b.byteLength, mimeType: 'application/pdf' } : null;
      },
      async downloadObjectBytes(path) {
        return objects.get(path) ?? null;
      },
      async removeObjects(paths) {
        for (const p of paths) objects.delete(p);
      },
      async listSessionObjects() {
        return [...objects.keys()];
      },
    };

    const strictHandler = createSessionsHandler({
      repository: strictRepo,
      storage: strictStorage,
      allowedOrigins: parseAllowedOrigins('https://filedrop.example'),
      codeHmacKey: VALID_HMAC_KEY,
      ipHashPepper: 'test-ip-hash-pepper-at-least-32-chars-long-009',
      now: () => now,
    });

    // Text flow retries cleanly on collision and ends in valid ready+code_hash state
    const ct = (await (
      await strictHandler(new Request('https://api.example/functions/v1/sessions/code', { method: 'POST' }))
    ).json()) as { id: string; sender_secret: string };
    const textRes = await strictHandler(
      new Request(`https://api.example/functions/v1/sessions/${ct.id}/text`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ct.sender_secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text_kind: 'code', text_body: 'int main() {}' }),
      }),
    );
    expect(textRes.status).toBe(200);
    expect(((await textRes.json()) as { collection_code: string }).collection_code).toMatch(/^\d{6}$/);

    // File flow finalizes atomically without calling transitionSession('ready')
    const cf = (await (
      await strictHandler(new Request('https://api.example/functions/v1/sessions/code', { method: 'POST' }))
    ).json()) as { id: string; sender_secret: string };
    await strictHandler(
      new Request(`https://api.example/functions/v1/sessions/${cf.id}/upload-url`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cf.sender_secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_name: 'lab.pdf', file_size: VALID_PDF.byteLength, mime_type: 'application/pdf' }),
      }),
    );
    const compRes = await strictHandler(
      new Request(`https://api.example/functions/v1/sessions/${cf.id}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cf.sender_secret}` },
      }),
    );
    expect(compRes.status).toBe(200);
    expect(((await compRes.json()) as { collection_code: string }).collection_code).toMatch(/^\d{6}$/);
  });
});
