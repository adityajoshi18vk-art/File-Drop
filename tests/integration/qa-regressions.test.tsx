import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { constantTimeEqual, hmacSha256Hex } from '../../supabase/functions/sessions/crypto.ts';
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
import { CollectCodePage } from '../../src/pages/CollectCodePage';
import { SendCodePage } from '../../src/pages/SendCodePage';
import { loadReceiverSession, saveReceiverSession } from '../../src/lib/sessionStore';

const APP_ORIGIN = 'https://filedrop.example';
const VALID_HMAC_KEY = 'qa-hmac-test-key-at-least-32-bytes-long-xyz789';
const VALID_PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF');

interface MockCache {
  store: Map<string, Response>;
  addAll: (urls: string[]) => Promise<void>;
  match: (req: Request | string) => Promise<Response | undefined>;
  put: (req: Request | string, res: Response) => Promise<void>;
}

function createSwRuntime(fetchMock: (req: Request) => Promise<Response>) {
  const cachesMap = new Map<string, MockCache>();
  const listeners = new Map<string, (event: unknown) => void>();

  function getOrCreateCache(name: string): MockCache {
    let cache = cachesMap.get(name);
    if (!cache) {
      const store = new Map<string, Response>();
      cache = {
        store,
        async addAll(urls: string[]) {
          for (const url of urls) {
            const res = await fetchMock(new Request(`${APP_ORIGIN}${url}`));
            store.set(`${APP_ORIGIN}${url}`, res.clone());
          }
        },
        async match(req: Request | string) {
          const key = typeof req === 'string' ? `${APP_ORIGIN}${req}` : req.url;
          return store.get(key);
        },
        async put(req: Request | string, res: Response) {
          const key = typeof req === 'string' ? `${APP_ORIGIN}${req}` : req.url;
          store.set(key, res);
        },
      };
      cachesMap.set(name, cache);
    }
    return cache;
  }

  const cachesApi = {
    open: vi.fn(async (name: string) => getOrCreateCache(name)),
    keys: vi.fn(async () => [...cachesMap.keys()]),
    delete: vi.fn(async (name: string) => cachesMap.delete(name)),
  };

  const selfMock = {
    location: { origin: APP_ORIGIN },
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
    addEventListener(type: string, handler: (event: unknown) => void) {
      listeners.set(type, handler);
    },
  };

  const swSource = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
  vm.runInNewContext(swSource, {
    self: selfMock,
    caches: cachesApi,
    fetch: fetchMock,
    URL,
    Request,
    Response,
    Headers,
    Set,
    Promise,
  });

  return {
    cachesMap,
    cachesApi,
    selfMock,
    async dispatchInstall() {
      const pending: Promise<unknown>[] = [];
      listeners.get('install')?.({
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
      });
      await Promise.all(pending);
    },
    async dispatchActivate() {
      const pending: Promise<unknown>[] = [];
      listeners.get('activate')?.({
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
      });
      await Promise.all(pending);
    },
    async dispatchFetch(request: Request): Promise<{ intercepted: boolean; response?: Response }> {
      let intercepted = false;
      let responsePromise: Promise<Response | undefined> | undefined;
      listeners.get('fetch')?.({
        request,
        respondWith(promise: Promise<Response | undefined>) {
          intercepted = true;
          responsePromise = promise;
        },
      });
      if (!intercepted) return { intercepted: false };
      return { intercepted: true, response: await responsePromise };
    },
  };
}

describe('actual public/sw.js runtime verification', () => {
  it('installs only static shell URLs and clears stale caches on activate', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('ok', {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        }),
    );
    const sw = createSwRuntime(fetchMock);
    await sw.cachesApi.open('file-drop-shell-old');

    await sw.dispatchInstall();
    await sw.dispatchActivate();

    expect(sw.selfMock.skipWaiting).toHaveBeenCalledOnce();
    expect(sw.selfMock.clients.claim).toHaveBeenCalledOnce();
    expect(sw.cachesMap.has('file-drop-shell-old')).toBe(false);
    const shell = sw.cachesMap.get('file-drop-shell-v2');
    expect(shell).toBeDefined();
    const cachedKeys = [...(shell?.store.keys() ?? [])];
    expect(cachedKeys.length).toBeGreaterThan(0);
    for (const key of cachedKeys) {
      expect(key.startsWith(APP_ORIGIN)).toBe(true);
      expect(key).not.toMatch(
        /\/(functions|rest|storage|auth|api|receive|send|collect|finished|error)/,
      );
      expect(key).not.toContain('?');
    }
  });

  it('bypasses API, Authorization, signed URLs, query strings, non-GET, and sensitive paths', async () => {
    const fetchMock = vi.fn(async () => new Response('network', { status: 200 }));
    const sw = createSwRuntime(fetchMock);
    await sw.dispatchInstall();

    const bypassedRequests = [
      new Request(`${APP_ORIGIN}/functions/v1/sessions`, { method: 'POST' }),
      new Request(`${APP_ORIGIN}/functions/v1/sessions/abc`, {
        headers: { Authorization: 'Bearer super-secret-receiver-token' },
      }),
      new Request(`${APP_ORIGIN}/rest/v1/sessions`),
      new Request(`${APP_ORIGIN}/storage/v1/object/sign/file-drop-private/obj.pdf?token=signed`),
      new Request(
        'https://example.supabase.co/storage/v1/object/upload/sign/bucket/obj?token=xyz',
        {
          method: 'PUT',
        },
      ),
      new Request(`${APP_ORIGIN}/api/status`),
      new Request(`${APP_ORIGIN}/assets/app.js?token=leak`),
      new Request(`${APP_ORIGIN}/assets/app.js`, {
        headers: { Authorization: 'Bearer secret' },
      }),
      new Request(`${APP_ORIGIN}/receive`, { method: 'GET' }),
      new Request(`${APP_ORIGIN}/send`, { method: 'GET' }),
      new Request(`${APP_ORIGIN}/collect`, { method: 'GET' }),
      new Request(`${APP_ORIGIN}/finished`, { method: 'GET' }),
      new Request(`${APP_ORIGIN}/error`, { method: 'GET' }),
    ];

    for (const req of bypassedRequests) {
      const result = await sw.dispatchFetch(req);
      expect(result.intercepted, `Expected bypass for ${req.method} ${req.url}`).toBe(false);
    }
    expect(fetchMock).toHaveBeenCalledTimes(
      sw.cachesMap.get('file-drop-shell-v2')?.store.size ?? 0,
    );
  });

  it('refuses to cache no-store, private, or non-ok static responses and caches basic 200 assets', async () => {
    const responsesByUrl = new Map<string, Response>();
    const makeBasic = (body: string, status: number, cacheControl?: string) => {
      const res = new Response(body, {
        status,
        headers: cacheControl ? { 'Cache-Control': cacheControl } : {},
      });
      Object.defineProperty(res, 'type', { value: 'basic' });
      return res;
    };

    responsesByUrl.set(`${APP_ORIGIN}/assets/no-store.js`, makeBasic('secret', 200, 'no-store'));
    responsesByUrl.set(
      `${APP_ORIGIN}/assets/private.js`,
      makeBasic('private', 200, 'private, max-age=60'),
    );
    responsesByUrl.set(`${APP_ORIGIN}/assets/missing.js`, makeBasic('nope', 404));
    responsesByUrl.set(
      `${APP_ORIGIN}/assets/bundle-v1.js`,
      makeBasic('export const ok = true;', 200, 'public, max-age=31536000, immutable'),
    );

    const fetchMock = vi.fn(async (req: Request) => {
      return responsesByUrl.get(req.url) ?? new Response('shell', { status: 200 });
    });

    const sw = createSwRuntime(fetchMock);
    await sw.dispatchInstall();

    for (const url of responsesByUrl.keys()) {
      const result = await sw.dispatchFetch(new Request(url));
      expect(result.intercepted).toBe(true);
    }

    const shell = sw.cachesMap.get('file-drop-shell-v2')!;
    expect(shell.store.has(`${APP_ORIGIN}/assets/no-store.js`)).toBe(false);
    expect(shell.store.has(`${APP_ORIGIN}/assets/private.js`)).toBe(false);
    expect(shell.store.has(`${APP_ORIGIN}/assets/missing.js`)).toBe(false);
    expect(shell.store.has(`${APP_ORIGIN}/assets/bundle-v1.js`)).toBe(true);
  });

  it('serves offline fallback on failed navigation without caching sensitive routes', async () => {
    let failNav = false;
    const fetchMock = vi.fn(async (req: Request) => {
      if (failNav && req.mode === 'navigate') {
        throw new TypeError('Failed to fetch');
      }
      if (req.url.endsWith('/offline.html')) {
        return new Response('<h1>Offline</h1>', { status: 200 });
      }
      return new Response('live-sensitive-page', { status: 200 });
    });

    const sw = createSwRuntime(fetchMock);
    await sw.dispatchInstall();

    const makeNavRequest = (url: string) => {
      const req = new Request(url);
      Object.defineProperty(req, 'mode', { value: 'navigate' });
      return req;
    };

    const onlineResult = await sw.dispatchFetch(makeNavRequest(`${APP_ORIGIN}/receive`));
    expect(onlineResult.intercepted).toBe(true);
    expect(await onlineResult.response?.text()).toBe('live-sensitive-page');
    expect(sw.cachesMap.get('file-drop-shell-v2')?.store.has(`${APP_ORIGIN}/receive`)).toBe(false);

    failNav = true;
    const offlineResult = await sw.dispatchFetch(makeNavRequest(`${APP_ORIGIN}/collect`));
    expect(offlineResult.intercepted).toBe(true);
    expect(await offlineResult.response?.text()).toBe('<h1>Offline</h1>');
    expect(sw.cachesMap.get('file-drop-shell-v2')?.store.has(`${APP_ORIGIN}/collect`)).toBe(false);
  });
});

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

function createQaHandlerHarness(options?: {
  statusSessionRateLimitPer10m?: number;
  collisionsToInject?: number;
}) {
  const now = new Date('2026-12-25T12:00:00.000Z');
  let collisionsRemaining = options?.collisionsToInject ?? 0;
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
      if (collisionsRemaining > 0) {
        collisionsRemaining -= 1;
        throw new CodeHashConflictError();
      }
      const row = sessions.get(sessionId);
      if (!row || !row.sender_hash || !constantTimeEqual(row.sender_hash, senderHash)) {
        return { ok: false, error_code: 'FORBIDDEN', expires_at: null };
      }
      if (row.status !== 'ready' || row.code_hash !== null || row.receiver_hash !== null) {
        return { ok: false, error_code: 'INVALID_TRANSITION', expires_at: row.expires_at };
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
          row.code_hash &&
          constantTimeEqual(row.code_hash, codeHash)
        ) {
          row.status = 'awaiting_approval';
          row.code_hash = null;
          row.claim_receiver_hash = claimReceiverHash;
          row.claim_expires_at = new Date(
            now.getTime() + approvalWindowSeconds * 1000,
          ).toISOString();
          return {
            ok: true,
            error_code: null,
            id: row.id,
            match_number: row.match_number,
            claim_expires_at: row.claim_expires_at,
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
      if (!row || !row.sender_hash || !constantTimeEqual(row.sender_hash, senderHash)) {
        return {
          ok: false,
          error_code: 'FORBIDDEN',
          new_status: null,
          previous_file_path: null,
          expires_at: null,
        };
      }
      if (decision === 'approve') {
        row.status = 'ready';
        row.receiver_hash = row.claim_receiver_hash;
        row.claim_receiver_hash = null;
        row.claim_expires_at = null;
        return {
          ok: true,
          error_code: null,
          new_status: 'ready',
          previous_file_path: row.file_path,
          expires_at: row.expires_at,
        };
      }
      const fp = row.file_path;
      row.status = 'cancelled';
      row.claim_receiver_hash = null;
      row.claim_expires_at = null;
      row.file_path = null;
      return {
        ok: true,
        error_code: null,
        new_status: 'cancelled',
        previous_file_path: fp,
        expires_at: row.expires_at,
      };
    },
    async transitionSession(
      sessionId: string,
      _actorRole: SessionRole,
      _actorHash: string,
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
      const previousStatus = row.status;
      const previousPath = row.file_path;
      row.status = targetStatus;
      if (payload?.file_path !== undefined) row.file_path = payload.file_path;
      if (payload?.file_name !== undefined) row.file_name = payload.file_name;
      if (payload?.file_size !== undefined) row.file_size = payload.file_size;
      if (payload?.mime_type !== undefined) row.mime_type = payload.mime_type;
      if (payload?.text_body !== undefined) row.text_body = payload.text_body;
      if (payload?.text_kind !== undefined) row.text_kind = payload.text_kind;
      return {
        ok: true,
        error_code: null,
        previous_status: previousStatus,
        new_status: row.status,
        previous_file_path: previousPath,
        expires_at: row.expires_at,
      };
    },
    async expireSessionIfOverdue(): Promise<SessionRecord | null> {
      return null;
    },
    async markStorageDeleted(): Promise<boolean> {
      return true;
    },
    async getActiveStorageBytes(): Promise<number> {
      return 0;
    },
    async countActiveSessions(): Promise<number> {
      return sessions.size;
    },
    async checkRateLimit(bucketKey: string, limit: number): Promise<RateLimitResult> {
      const next = (rateCounts.get(bucketKey) ?? 0) + 1;
      rateCounts.set(bucketKey, next);
      return {
        allowed: next <= limit,
        current_count: next,
        limit_max: limit,
        retry_after_seconds: next <= limit ? 0 : 60,
      };
    },
  };

  const storage: StorageAdapter = {
    async createSignedUploadUrl(path: string) {
      return { uploadUrl: `https://storage.example/upload/${path}`, expiresInSeconds: 120 };
    },
    async createSignedDownloadUrl(path: string) {
      return `https://storage.example/download/${path}`;
    },
    async getObjectMetadata(path: string) {
      const data = objects.get(path);
      return data ? { path, size: data.byteLength, mimeType: 'application/pdf' } : null;
    },
    async downloadObjectBytes(path: string) {
      return objects.get(path) ?? null;
    },
    async removeObjects(paths: readonly string[]) {
      for (const path of paths) objects.delete(path);
    },
    async listSessionObjects() {
      return [...objects.keys()];
    },
  };

  const handler = createSessionsHandler({
    repository,
    storage,
    allowedOrigins: parseAllowedOrigins(APP_ORIGIN),
    codeHmacKey: VALID_HMAC_KEY,
    ipHashPepper: 'qa-rate-salt-at-least-32-chars-long-123456',
    trustedProxy: { trustCfConnectingIp: true },
    statusSessionRateLimitPer10m: options?.statusSessionRateLimitPer10m ?? 400,
    now: () => now,
  });

  return {
    handler,
    sessions,
    objects,
    setCollisions(count: number) {
      collisionsRemaining = count;
    },
    async seedCodeHash(sessionId: string, code: string) {
      const row = sessions.get(sessionId);
      if (row) row.code_hash = await hmacSha256Hex(VALID_HMAC_KEY, code);
    },
  };
}

describe('QA backend regressions', () => {
  it('rate-limits pending claimant status polling per session even when IP rotates', async () => {
    const harness = createQaHandlerHarness({ statusSessionRateLimitPer10m: 2 });

    const createRes = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/code`, {
        method: 'POST',
        headers: { Origin: APP_ORIGIN, 'cf-connecting-ip': '203.0.113.1' },
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; sender_secret: string };

    const textRes = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${created.id}/text`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${created.sender_secret}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.1',
        },
        body: JSON.stringify({ text_body: 'hello lab', text_kind: 'plain' }),
      }),
    );
    expect(textRes.status).toBe(200);
    const textBody = (await textRes.json()) as { collection_code: string };

    const claimRes = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/claim`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.2',
        },
        body: JSON.stringify({ code: textBody.collection_code }),
      }),
    );
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as { id: string; receiver_secret: string };

    const poll1 = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${claimed.id}`, {
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${claimed.receiver_secret}`,
          'cf-connecting-ip': '198.51.100.10',
        },
      }),
    );
    const poll2 = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${claimed.id}`, {
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${claimed.receiver_secret}`,
          'cf-connecting-ip': '198.51.100.11',
        },
      }),
    );
    const poll3 = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${claimed.id}`, {
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${claimed.receiver_secret}`,
          'cf-connecting-ip': '198.51.100.12',
        },
      }),
    );

    expect(poll1.status).toBe(200);
    expect(poll2.status).toBe(200);
    expect(poll3.status).toBe(429);
    expect(((await poll3.json()) as { error: string }).error).toBe('RATE_LIMITED');
  });

  it('recovers cleanly on retry after 5 transient code collisions during file complete', async () => {
    const harness = createQaHandlerHarness({ collisionsToInject: 5 });

    const createRes = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/code`, {
        method: 'POST',
        headers: { Origin: APP_ORIGIN, 'cf-connecting-ip': '203.0.113.5' },
      }),
    );
    const created = (await createRes.json()) as { id: string; sender_secret: string };

    const uploadUrlRes = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${created.id}/upload-url`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${created.sender_secret}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.5',
        },
        body: JSON.stringify({
          file_name: 'lab.pdf',
          file_size: VALID_PDF.byteLength,
          mime_type: 'application/pdf',
        }),
      }),
    );
    expect(uploadUrlRes.status).toBe(200);
    const filePath = harness.sessions.get(created.id)?.file_path;
    expect(filePath).toBeTruthy();
    harness.objects.set(filePath!, VALID_PDF);

    const firstComplete = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${created.id}/complete`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${created.sender_secret}`,
          'cf-connecting-ip': '203.0.113.5',
        },
      }),
    );
    expect(firstComplete.status).toBe(503);
    expect(((await firstComplete.json()) as { error: string }).error).toBe('SERVICE_UNAVAILABLE');

    // Retry succeeds without re-uploading once collisions clear.
    harness.setCollisions(0);
    const retryComplete = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${created.id}/complete`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${created.sender_secret}`,
          'cf-connecting-ip': '203.0.113.5',
        },
      }),
    );
    expect(retryComplete.status).toBe(200);
    const completed = (await retryComplete.json()) as { collection_code: string };
    expect(completed.collection_code).toMatch(/^\d{6}$/);

    // Subsequent duplicate complete now returns 409 because code is already issued.
    const dupComplete = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${created.id}/complete`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${created.sender_secret}`,
          'cf-connecting-ip': '203.0.113.5',
        },
      }),
    );
    expect(dupComplete.status).toBe(409);
  });

  it('recovers cleanly on retry after 5 transient code collisions during text submission and preserves error message', async () => {
    const harness = createQaHandlerHarness({ collisionsToInject: 5 });

    const createRes = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/code`, {
        method: 'POST',
        headers: { Origin: APP_ORIGIN, 'cf-connecting-ip': '203.0.113.6' },
      }),
    );
    const created = (await createRes.json()) as { id: string; sender_secret: string };

    const firstText = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${created.id}/text`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${created.sender_secret}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.6',
        },
        body: JSON.stringify({ text_body: 'int main() { return 0; }', text_kind: 'code' }),
      }),
    );
    expect(firstText.status).toBe(503);
    const firstErr = (await firstText.json()) as { error: string; message: string };
    expect(firstErr.error).toBe('SERVICE_UNAVAILABLE');
    expect(firstErr.message).toMatch(/unique collection code/i);

    harness.setCollisions(0);
    const retryText = await harness.handler(
      new Request(`${APP_ORIGIN}/sessions/${created.id}/text`, {
        method: 'POST',
        headers: {
          Origin: APP_ORIGIN,
          Authorization: `Bearer ${created.sender_secret}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.6',
        },
        body: JSON.stringify({ text_body: 'int main() { return 0; }', text_kind: 'code' }),
      }),
    );
    expect(retryText.status).toBe(200);
    const okBody = (await retryText.json()) as { collection_code: string; text_kind: string };
    expect(okBody.collection_code).toMatch(/^\d{6}$/);
    expect(okBody.text_kind).toBe('code');
  });
});

describe('CollectCodePage and SendCodePage integration', () => {
  afterEach(() => {
    window.sessionStorage.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('CollectCodePage validates 6 digits, shows uniform error, hides file before approval, and navigates on ready', async () => {
    vi.stubEnv('VITE_APP_URL', APP_ORIGIN);
    vi.stubEnv('VITE_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-placeholder');
    vi.stubEnv('VITE_API_BASE_URL', `${APP_ORIGIN}/functions/v1`);
    vi.stubEnv('VITE_POLL_INTERVAL_MS', '25');

    let statusCall = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/sessions/claim')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { code?: string };
        if (body.code === '000000') {
          return new Response(
            JSON.stringify({
              error: 'INVALID_OR_EXPIRED_CODE',
              message: 'That code is invalid or expired.',
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: '22222222-2222-4222-8222-222222222222',
            receiver_secret: 'RECEIVER_CLAIM_SECRET_abcdefghijklmnopqrstuvwxyz12',
            match_number: 42,
            status: 'awaiting_approval',
            claim_expires_at: new Date(Date.now() + 120_000).toISOString(),
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      statusCall += 1;
      if (statusCall === 1) {
        return new Response(
          JSON.stringify({
            id: '22222222-2222-4222-8222-222222222222',
            role: 'receiver',
            status: 'awaiting_approval',
            match_number: 42,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            claim_expires_at: new Date(Date.now() + 120_000).toISOString(),
            phone_connected: true,
            can_download: false,
            file: null,
            text_body: null,
            text_kind: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: '22222222-2222-4222-8222-222222222222',
          role: 'receiver',
          status: 'ready',
          match_number: 42,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          phone_connected: true,
          can_download: true,
          file: { name: 'notes.pdf', size: 1200, mime_type: 'application/pdf' },
          text_body: null,
          text_kind: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    render(
      <MemoryRouter initialEntries={['/collect']}>
        <Routes>
          <Route path="/collect" element={<CollectCodePage />} />
          <Route path="/receive/received" element={<div>Received Route Reached</div>} />
          <Route path="/error" element={<div>Error Route Reached</div>} />
        </Routes>
      </MemoryRouter>,
    );

    const input = screen.getByLabelText('Collection code');
    fireEvent.change(input, { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request approval' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('INVALID_CODE');

    fireEvent.change(input, { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request approval' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('INVALID_OR_EXPIRED_CODE');

    fireEvent.change(input, { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request approval' }));

    expect(
      await screen.findByRole('heading', { name: 'Approve this computer on your phone' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('notes.pdf')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /download/i })).not.toBeInTheDocument();
    expect(loadReceiverSession()?.matchNumber).toBe(42);

    expect(await screen.findByText('Received Route Reached')).toBeInTheDocument();
  });

  it('CollectCodePage clears session and redirects to expired error when approval times out', async () => {
    vi.stubEnv('VITE_APP_URL', APP_ORIGIN);
    vi.stubEnv('VITE_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-placeholder');
    vi.stubEnv('VITE_API_BASE_URL', `${APP_ORIGIN}/functions/v1`);
    vi.stubEnv('VITE_POLL_INTERVAL_MS', '25');
    saveReceiverSession({
      id: '33333333-3333-4333-8333-333333333333',
      receiverSecret: 'OLD_SECRET_abcdefghijklmnopqrstuvwxyz123456',
      matchNumber: 12,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/sessions/claim')) {
        return new Response(
          JSON.stringify({
            id: '44444444-4444-4444-8444-444444444444',
            receiver_secret: 'NEW_SECRET_abcdefghijklmnopqrstuvwxyz123456',
            match_number: 77,
            status: 'awaiting_approval',
            claim_expires_at: new Date(Date.now() + 120_000).toISOString(),
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: '44444444-4444-4444-8444-444444444444',
          role: 'receiver',
          status: 'expired',
          match_number: 77,
          expires_at: new Date(Date.now() - 1000).toISOString(),
          phone_connected: true,
          can_download: false,
          file: null,
          text_body: null,
          text_kind: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    render(
      <MemoryRouter initialEntries={['/collect']}>
        <Routes>
          <Route path="/collect" element={<CollectCodePage />} />
          <Route path="/error" element={<div>Expired Error Route</div>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByLabelText('Collection code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request approval' }));

    expect(await screen.findByText('Expired Error Route')).toBeInTheDocument();
    expect(loadReceiverSession()).toBeNull();
  });

  it('SendCodePage uploads file, shows 6-digit code, prompts approval, and handles approve + reject', async () => {
    vi.stubEnv('VITE_APP_URL', APP_ORIGIN);
    vi.stubEnv('VITE_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-key-placeholder');
    vi.stubEnv('VITE_API_BASE_URL', `${APP_ORIGIN}/functions/v1`);
    vi.stubEnv('VITE_POLL_INTERVAL_MS', '25');

    let decisionCalled: string | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/sessions/code')) {
        return new Response(
          JSON.stringify({
            id: '55555555-5555-4555-8555-555555555555',
            flow_type: 'code',
            sender_secret: 'CODE_SENDER_SECRET_abcdefghijklmnopqrstuvwxyz12',
            match_number: 88,
            status: 'joined',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/upload-url')) {
        return new Response(
          JSON.stringify({
            upload_url: 'https://example.supabase.co/storage/v1/upload/obj',
            expires_in: 120,
            max_size_bytes: 26214400,
            content_type: 'application/pdf',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/complete')) {
        return new Response(
          JSON.stringify({
            id: '55555555-5555-4555-8555-555555555555',
            status: 'ready',
            file: { name: 'lab-sheet.pdf', size: 8, mime_type: 'application/pdf' },
            collection_code: '654321',
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/approve')) {
        decisionCalled = JSON.parse(String(init?.body ?? '{}')).decision as string;
        return new Response(
          JSON.stringify({
            id: '55555555-5555-4555-8555-555555555555',
            status: decisionCalled === 'approve' ? 'ready' : 'cancelled',
            decision: decisionCalled,
            file_deleted: decisionCalled === 'reject',
            deletion_status: decisionCalled === 'reject' ? 'deleted' : undefined,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: '55555555-5555-4555-8555-555555555555',
          role: 'sender',
          status: 'awaiting_approval',
          match_number: 88,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          claim_expires_at: new Date(Date.now() + 120_000).toISOString(),
          can_download: false,
          file: { name: 'lab-sheet.pdf', size: 8, mime_type: 'application/pdf' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    // Mock XMLHttpRequest used by uploadFileDirect for real progress events.
    const OriginalXhr = globalThis.XMLHttpRequest;
    class MockXhr {
      private listeners = new Map<string, Array<() => void>>();
      upload = {
        addEventListener(
          type: string,
          handler: (e: { lengthComputable: boolean; loaded: number; total: number }) => void,
        ) {
          if (type === 'progress') {
            queueMicrotask(() => handler({ lengthComputable: true, loaded: 8, total: 8 }));
          }
        },
      };
      status = 200;
      addEventListener(type: string, handler: () => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(handler);
        this.listeners.set(type, list);
      }
      open() {}
      setRequestHeader() {}
      abort() {
        for (const fn of this.listeners.get('abort') ?? []) fn();
      }
      send() {
        queueMicrotask(() => {
          for (const fn of this.listeners.get('load') ?? []) fn();
        });
      }
    }
    vi.stubGlobal('XMLHttpRequest', MockXhr);

    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/send/code']}>
          <Routes>
            <Route path="/send/code" element={<SendCodePage />} />
            <Route path="/error" element={<div>Cancelled Route Reached</div>} />
          </Routes>
        </MemoryRouter>,
      );

      const fileInput = container.querySelector('input[type="file"]');
      expect(fileInput).not.toBeNull();
      fireEvent.change(fileInput!, {
        target: { files: [new File(['%PDF-1.7'], 'lab-sheet.pdf', { type: 'application/pdf' })] },
      });

      fireEvent.click(screen.getByRole('button', { name: 'Upload and get 6-digit code' }));

      // Polling transitions straight into awaiting_approval once code is issued.
      expect(
        await screen.findByRole('heading', { name: 'Approve this computer?' }),
      ).toBeInTheDocument();
      expect(screen.getByLabelText('Match number 8 8')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Reject and delete file' }));
      await waitFor(() => {
        expect(decisionCalled).toBe('reject');
      });
      expect(await screen.findByText('Cancelled Route Reached')).toBeInTheDocument();
    } finally {
      vi.stubGlobal('XMLHttpRequest', OriginalXhr);
    }
  });
});
