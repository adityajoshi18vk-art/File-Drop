import { describe, expect, it } from 'vitest';
import { constantTimeEqual, sha256Hex } from '../../supabase/functions/sessions/crypto.ts';
import { parseAllowedOrigins } from '../../supabase/functions/sessions/cors.ts';
import {
  MAX_FILE_SIZE_BYTES,
  inspectUploadedBytes,
  sanitizeDownloadFilename,
  validateUploadMetadata,
} from '../../supabase/functions/sessions/fileValidation.ts';
import { createSessionsHandler } from '../../supabase/functions/sessions/handler.ts';
import type {
  CreateSessionInput,
  JoinSessionResult,
  RateLimitResult,
  SessionRecord,
  SessionRepository,
  SessionRole,
  SignedUploadResult,
  StorageAdapter,
  StorageObjectMetadata,
  TransitionPayload,
  TransitionResult,
} from '../../supabase/functions/sessions/types.ts';

function createHarness(options?: {
  allowZipUploads?: boolean;
  uploadsEnabled?: boolean;
  globalStorageCapBytes?: number;
  uploadRateLimitPer10m?: number;
}) {
  let currentTime = new Date('2026-12-25T10:00:00.000Z');
  const sessions = new Map<string, SessionRecord>();
  const objects = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  const rateCounts = new Map<string, number>();
  const signedDownloadCalls: Array<{ path: string; ttl: number; filename: string }> = [];
  const issuedUploadPaths: string[] = [];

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
        created_at: currentTime.toISOString(),
        expires_at: input.expires_at,
      };
      sessions.set(record.id, record);
      return record;
    },

    async getSessionById(sessionId: string): Promise<SessionRecord | null> {
      return sessions.get(sessionId) ?? null;
    },

    async joinSession(
      sessionId: string,
      joinHash: string,
      senderHash: string,
    ): Promise<JoinSessionResult> {
      const record = sessions.get(sessionId);
      if (!record) {
        return { ok: false, error_code: 'SESSION_NOT_FOUND', match_number: null, expires_at: null };
      }
      if (new Date(record.expires_at).getTime() <= currentTime.getTime()) {
        sessions.set(sessionId, { ...record, status: 'expired', join_hash: null });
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
      sessions.set(sessionId, {
        ...record,
        status: 'joined',
        sender_hash: senderHash,
        join_hash: null,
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
      payload?: TransitionPayload,
    ): Promise<TransitionResult> {
      const record = sessions.get(sessionId);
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
      if (
        record.status === 'cancelled' ||
        record.status === 'done' ||
        record.status === 'expired'
      ) {
        return {
          ok: false,
          error_code:
            record.status === 'cancelled'
              ? 'SESSION_CANCELLED'
              : record.status === 'expired'
                ? 'SESSION_EXPIRED'
                : 'SESSION_CLOSED',
          previous_status: record.status,
          new_status: record.status,
          previous_file_path: record.file_path,
          expires_at: record.expires_at,
        };
      }
      if (new Date(record.expires_at).getTime() <= currentTime.getTime()) {
        sessions.set(sessionId, { ...record, status: 'expired', join_hash: null });
        return {
          ok: false,
          error_code: 'SESSION_EXPIRED',
          previous_status: record.status,
          new_status: 'expired',
          previous_file_path: record.file_path,
          expires_at: record.expires_at,
        };
      }

      if (targetStatus === 'uploading') {
        if (
          actorRole !== 'sender' ||
          (record.status !== 'joined' && record.status !== 'uploading')
        ) {
          return {
            ok: false,
            error_code: 'INVALID_TRANSITION',
            previous_status: record.status,
            new_status: record.status,
            previous_file_path: null,
            expires_at: record.expires_at,
          };
        }
        sessions.set(sessionId, {
          ...record,
          status: 'uploading',
          file_path: payload?.file_path ?? record.file_path,
          file_name: payload?.file_name ?? record.file_name,
          file_size: payload?.file_size ?? record.file_size,
          mime_type: payload?.mime_type ?? record.mime_type,
        });
        return {
          ok: true,
          error_code: null,
          previous_status: record.status,
          new_status: 'uploading',
          previous_file_path: record.file_path,
          expires_at: record.expires_at,
        };
      }

      if (targetStatus === 'ready') {
        if (actorRole !== 'sender' || record.status !== 'uploading') {
          return {
            ok: false,
            error_code: 'INVALID_TRANSITION',
            previous_status: record.status,
            new_status: record.status,
            previous_file_path: null,
            expires_at: record.expires_at,
          };
        }
        sessions.set(sessionId, {
          ...record,
          status: 'ready',
          file_size: payload?.file_size ?? record.file_size,
          mime_type: payload?.mime_type ?? record.mime_type,
        });
        return {
          ok: true,
          error_code: null,
          previous_status: record.status,
          new_status: 'ready',
          previous_file_path: record.file_path,
          expires_at: record.expires_at,
        };
      }

      sessions.set(sessionId, { ...record, status: targetStatus, join_hash: null });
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
      const record = sessions.get(sessionId);
      if (!record) return null;
      if (
        ['waiting', 'joined', 'uploading', 'ready'].includes(record.status) &&
        new Date(record.expires_at).getTime() <= currentTime.getTime()
      ) {
        const updated: SessionRecord = { ...record, status: 'expired', join_hash: null };
        sessions.set(sessionId, updated);
        return updated;
      }
      return null;
    },

    async markStorageDeleted(sessionId: string): Promise<boolean> {
      const record = sessions.get(sessionId);
      if (!record) return false;
      sessions.set(sessionId, {
        ...record,
        file_path: null,
        file_name: null,
        file_size: null,
        mime_type: null,
        text_body: null,
      });
      return true;
    },

    async getActiveStorageBytes(): Promise<number> {
      let total = 0;
      for (const session of sessions.values()) {
        if (session.file_path && session.file_size) {
          total += session.file_size;
        }
      }
      return total;
    },

    async countActiveSessions(): Promise<number> {
      let count = 0;
      for (const session of sessions.values()) {
        if (['waiting', 'joined', 'uploading', 'ready'].includes(session.status)) {
          count += 1;
        }
      }
      return count;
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
    async createSignedUploadUrl(path: string): Promise<SignedUploadResult> {
      issuedUploadPaths.push(path);
      return {
        uploadUrl: `https://storage.local/upload/sign/file-drop-private/${path}?token=signed-up`,
        expiresInSeconds: 120,
      };
    },

    async createSignedDownloadUrl(
      path: string,
      expiresInSeconds: number,
      downloadFilename: string,
    ): Promise<string> {
      signedDownloadCalls.push({ path, ttl: expiresInSeconds, filename: downloadFilename });
      return `https://storage.local/object/sign/file-drop-private/${path}?token=signed-dl&download=${encodeURIComponent(downloadFilename)}`;
    },

    async getObjectMetadata(path: string): Promise<StorageObjectMetadata | null> {
      const obj = objects.get(path);
      if (!obj) return null;
      return { path, size: obj.bytes.byteLength, mimeType: obj.mimeType };
    },

    async downloadObjectBytes(path: string): Promise<Uint8Array | null> {
      return objects.get(path)?.bytes ?? null;
    },

    async removeObjects(paths: readonly string[]): Promise<void> {
      for (const path of paths) {
        objects.delete(path);
      }
    },

    async listSessionObjects(sessionId: string): Promise<readonly string[]> {
      return Array.from(objects.keys()).filter((key) => key.startsWith(`${sessionId}/`));
    },
  };

  const handler = createSessionsHandler({
    repository,
    storage,
    allowedOrigins: parseAllowedOrigins('https://filedrop.example'),
    allowZipUploads: options?.allowZipUploads ?? false,
    uploadsEnabled: options?.uploadsEnabled ?? true,
    ipHashPepper: 'test-ip-hash-pepper-at-least-32-chars-long-005',
    trustedProxy: { trustCfConnectingIp: true },
    globalStorageCapBytes: options?.globalStorageCapBytes ?? 500 * 1024 * 1024,
    uploadRateLimitPer10m: options?.uploadRateLimitPer10m ?? 10,
    now: () => currentTime,
  });

  async function createPairedSession() {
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
    signedDownloadCalls,
    issuedUploadPaths,
    createPairedSession,
    advanceMs: (ms: number) => {
      currentTime = new Date(currentTime.getTime() + ms);
    },
  };
}

const VALID_PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');
const FAKE_EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

describe('file validation & magic-byte inspection', () => {
  it('enforces exact 25 MiB boundary and rejects ZIP by default', () => {
    expect(
      validateUploadMetadata('exact.pdf', MAX_FILE_SIZE_BYTES, 'application/pdf', false).ok,
    ).toBe(true);
    expect(
      validateUploadMetadata('over.pdf', MAX_FILE_SIZE_BYTES + 1, 'application/pdf', false).ok,
    ).toBe(false);
    expect(validateUploadMetadata('archive.zip', 100, 'application/zip', false).ok).toBe(false);
    expect(validateUploadMetadata('archive.zip', 100, 'application/zip', true).ok).toBe(true);
  });

  it('rejects path traversal, control chars, reserved names, and preserves Unicode', () => {
    expect(validateUploadMetadata('../secret.pdf', 100, 'application/pdf', false).ok).toBe(false);
    expect(validateUploadMetadata('dir/file.pdf', 100, 'application/pdf', false).ok).toBe(false);
    expect(validateUploadMetadata('CON.pdf', 100, 'application/pdf', false).ok).toBe(false);
    const unicode = validateUploadMetadata(
      'C++ Practical प्रश्न 04.pdf',
      100,
      'application/pdf',
      false,
    );
    expect(unicode.ok).toBe(true);
    if (unicode.ok) {
      expect(unicode.sanitizedName).toBe('C++ Practical प्रश्न 04.pdf');
    }
    expect(sanitizeDownloadFilename('bad"name\r\n.pdf')).toBe('bad_name__.pdf');
  });

  it('validates binary signatures, Office markers, and rejects malformed text/executables', () => {
    expect(inspectUploadedBytes(VALID_PDF, 'lab.pdf', 'application/pdf', false).ok).toBe(true);
    expect(inspectUploadedBytes(VALID_PNG, 'img.png', 'image/png', false).ok).toBe(true);
    expect(inspectUploadedBytes(FAKE_EXE, 'renamed.pdf', 'application/pdf', false).ok).toBe(false);
    expect(
      inspectUploadedBytes(new Uint8Array([1, 2, 3, 4]), 'bad.pdf', 'application/pdf', false).ok,
    ).toBe(false);
    expect(
      inspectUploadedBytes(new Uint8Array([0x48, 0x00, 0x69]), 'code.cpp', 'text/plain', false).ok,
    ).toBe(false);
    expect(
      inspectUploadedBytes(new Uint8Array([0xff, 0xfe, 0x80]), 'bad.txt', 'text/plain', false).ok,
    ).toBe(false);

    const fakeDocx = new Uint8Array([
      0x50,
      0x4b,
      0x03,
      0x04,
      ...new TextEncoder().encode('plain zip'),
    ]);
    expect(
      inspectUploadedBytes(
        fakeDocx,
        'fake.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        false,
      ).ok,
    ).toBe(false);

    const buildMinimalZip = (entries: readonly string[]): Uint8Array => {
      const enc = new TextEncoder();
      const parts: Uint8Array[] = [];
      const cdParts: Uint8Array[] = [];
      let offset = 0;

      for (const name of entries) {
        const nameBytes = enc.encode(name);
        const lfh = new Uint8Array(30 + nameBytes.length);
        lfh.set([0x50, 0x4b, 0x03, 0x04], 0);
        lfh[26] = nameBytes.length & 0xff;
        lfh[27] = (nameBytes.length >> 8) & 0xff;
        lfh.set(nameBytes, 30);
        parts.push(lfh);

        const cdh = new Uint8Array(46 + nameBytes.length);
        cdh.set([0x50, 0x4b, 0x01, 0x02], 0);
        cdh[28] = nameBytes.length & 0xff;
        cdh[29] = (nameBytes.length >> 8) & 0xff;
        cdh[42] = offset & 0xff;
        cdh[43] = (offset >> 8) & 0xff;
        cdh[44] = (offset >> 16) & 0xff;
        cdh[45] = (offset >> 24) & 0xff;
        cdh.set(nameBytes, 46);
        cdParts.push(cdh);

        offset += lfh.length;
      }

      const cdOffset = offset;
      const cdSize = cdParts.reduce((sum, p) => sum + p.length, 0);
      const eocd = new Uint8Array(22);
      eocd.set([0x50, 0x4b, 0x05, 0x06], 0);
      eocd[8] = entries.length & 0xff;
      eocd[10] = entries.length & 0xff;
      eocd[12] = cdSize & 0xff;
      eocd[13] = (cdSize >> 8) & 0xff;
      eocd[14] = (cdSize >> 16) & 0xff;
      eocd[15] = (cdSize >> 24) & 0xff;
      eocd[16] = cdOffset & 0xff;
      eocd[17] = (cdOffset >> 8) & 0xff;
      eocd[18] = (cdOffset >> 16) & 0xff;
      eocd[19] = (cdOffset >> 24) & 0xff;

      const all = [...parts, ...cdParts, eocd];
      const total = all.reduce((sum, p) => sum + p.length, 0);
      const out = new Uint8Array(total);
      let cursor = 0;
      for (const p of all) {
        out.set(p, cursor);
        cursor += p.length;
      }
      return out;
    };

    const validDocx = buildMinimalZip(['[Content_Types].xml', 'word/document.xml']);
    expect(
      inspectUploadedBytes(
        validDocx,
        'valid.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        false,
      ).ok,
    ).toBe(true);
  });
});

describe('file transfer endpoints & security checks', () => {
  it('completes a normal PDF transfer using random storage key and 60s attachment download URL', async () => {
    const h = createHarness();
    const { sessionId, receiverSecret, senderSecret } = await h.createPairedSession();

    const upUrlRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/upload-url`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${senderSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          file_name: 'C++ Practical प्रश्न 04.pdf',
          file_size: VALID_PDF.byteLength,
          mime_type: 'application/pdf',
        }),
      }),
    );
    expect(upUrlRes.status).toBe(200);
    const key = h.issuedUploadPaths[0]!;
    expect(key).not.toContain('Practical');
    expect(key.startsWith(`${sessionId}/`)).toBe(true);

    // Simulate direct browser upload to private storage
    h.objects.set(key, { bytes: VALID_PDF, mimeType: 'application/pdf' });

    const completeRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}` },
      }),
    );
    expect(completeRes.status).toBe(200);

    // Duplicate completion is refused
    const dupComplete = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}` },
      }),
    );
    expect(dupComplete.status).toBe(409);

    // Sender cannot request download URL
    const senderDl = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/download-url`, {
        headers: { Authorization: `Bearer ${senderSecret}` },
      }),
    );
    expect(senderDl.status).toBe(403);

    // Unauthorized download refused
    const unauthDl = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/download-url`),
    );
    expect(unauthDl.status).toBe(401);

    // Receiver gets 60s attachment download URL with Unicode filename preserved
    const receiverDl = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/download-url`, {
        headers: { Authorization: `Bearer ${receiverSecret}` },
      }),
    );
    expect(receiverDl.status).toBe(200);
    const dlBody = (await receiverDl.json()) as { expires_in: number; download_url: string };
    expect(dlBody.expires_in).toBe(60);
    expect(dlBody.download_url).not.toContain('/public/');
    expect(h.signedDownloadCalls[0]?.ttl).toBe(60);
    expect(h.signedDownloadCalls[0]?.filename).toBe('C++ Practical प्रश्न 04.pdf');

    // DELETE immediately removes storage object, scrubs metadata, and returns explicit confirmation
    const doneRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${receiverSecret}` },
      }),
    );
    expect(doneRes.status).toBe(200);
    expect(
      (await doneRes.json()) as { file_deleted: boolean; deletion_status: string },
    ).toMatchObject({
      file_deleted: true,
      deletion_status: 'deleted',
    });
    expect(h.objects.size).toBe(0);

    // Repeat Done is safe and idempotent
    const repeatDone = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${receiverSecret}` },
      }),
    );
    expect(repeatDone.status).toBe(200);
    expect(
      (await repeatDone.json()) as { already_closed: boolean; deletion_status: string },
    ).toMatchObject({
      already_closed: true,
      deletion_status: 'already_deleted',
    });

    // Download after Done is refused
    const afterDoneDl = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/download-url`, {
        headers: { Authorization: `Bearer ${receiverSecret}` },
      }),
    );
    expect(afterDoneDl.status).toBe(409);
  });

  it('rejects EXE renamed to PDF and deletes the rejected object immediately', async () => {
    const h = createHarness();
    const { sessionId, senderSecret } = await h.createPairedSession();

    await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/upload-url`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file_name: 'question.pdf',
          file_size: 100,
          mime_type: 'application/pdf',
        }),
      }),
    );
    const key = h.issuedUploadPaths[0]!;
    h.objects.set(key, { bytes: FAKE_EXE, mimeType: 'application/pdf' });

    const completeRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}` },
      }),
    );
    expect(completeRes.status).toBe(400);
    expect((await completeRes.json()) as { error: string }).toMatchObject({
      error: 'INVALID_FILE_SIGNATURE',
    });
    expect(h.objects.has(key)).toBe(false);
  });

  it('rejects wrong MIME type, missing storage object, and oversized actual bytes', async () => {
    const h = createHarness();
    const { sessionId, senderSecret } = await h.createPairedSession();

    const wrongMime = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/upload-url`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file_name: 'doc.pdf',
          file_size: 100,
          mime_type: 'application/x-msdownload',
        }),
      }),
    );
    expect(wrongMime.status).toBe(400);

    await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/upload-url`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file_name: 'doc.pdf',
          file_size: 100,
          mime_type: 'application/pdf',
        }),
      }),
    );

    const missingObj = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}` },
      }),
    );
    expect(missingObj.status).toBe(400);
    expect((await missingObj.json()) as { error: string }).toMatchObject({
      error: 'STORAGE_OBJECT_MISSING',
    });

    // Oversized object despite small declared size is deleted and rejected with 413
    const key = h.issuedUploadPaths[0]!;
    h.objects.set(key, {
      bytes: new Uint8Array(MAX_FILE_SIZE_BYTES + 1),
      mimeType: 'application/pdf',
    });
    const tooLarge = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${senderSecret}` },
      }),
    );
    expect(tooLarge.status).toBe(413);
    expect(h.objects.has(key)).toBe(false);
  });

  it('purges late uploads after expiry or cancellation', async () => {
    const h = createHarness();
    const s1 = await h.createPairedSession();
    await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${s1.sessionId}/upload-url`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s1.senderSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file_name: 'late.pdf',
          file_size: 50,
          mime_type: 'application/pdf',
        }),
      }),
    );
    const key1 = h.issuedUploadPaths[0]!;
    h.advanceMs(10 * 60 * 1000 + 1);
    h.objects.set(key1, { bytes: VALID_PDF, mimeType: 'application/pdf' });

    const expiredComplete = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${s1.sessionId}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s1.senderSecret}` },
      }),
    );
    expect(expiredComplete.status).toBe(410);
    expect(h.objects.has(key1)).toBe(false);

    // Cancelled session rejects late upload and deletes it immediately
    const s2 = await h.createPairedSession();
    await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${s2.sessionId}/upload-url`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s2.senderSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file_name: 'late2.pdf',
          file_size: 50,
          mime_type: 'application/pdf',
        }),
      }),
    );
    const key2 = h.issuedUploadPaths[1]!;
    await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${s2.sessionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${s2.receiverSecret}` },
      }),
    );
    // Simulate late direct upload using previously issued signed URL
    h.objects.set(key2, { bytes: VALID_PDF, mimeType: 'application/pdf' });
    const cancelledComplete = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${s2.sessionId}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s2.senderSecret}` },
      }),
    );
    expect(cancelledComplete.status).toBe(409);
    expect(h.objects.has(key2)).toBe(false);
  });

  it('keeps secret hashes out of API responses and verifies sha256Hex usage', async () => {
    const h = createHarness();
    const { sessionId, receiverSecret } = await h.createPairedSession();
    const statusRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}`, {
        headers: { Authorization: `Bearer ${receiverSecret}` },
      }),
    );
    const text = await statusRes.text();
    expect(text).not.toContain(await sha256Hex(receiverSecret));
  });
});
