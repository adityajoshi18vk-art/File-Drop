import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { constantTimeEqual } from '../../supabase/functions/sessions/crypto.ts';
import { parseAllowedOrigins } from '../../supabase/functions/sessions/cors.ts';
import { createSessionsHandler } from '../../supabase/functions/sessions/handler.ts';
import {
  MAX_TEXT_CHARS,
  validateServerTextSubmission,
} from '../../supabase/functions/sessions/textValidation.ts';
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
import { TextDisplay } from '../../src/components/transfer/TextDisplay';
import { isSafeHttpUrl, parseSafeTextSegments } from '../../src/utils/safeLinks';
import { validateTextSnippet } from '../../src/lib/validation';

function createTextHarness() {
  const now = new Date('2026-12-25T12:00:00.000Z');
  const sessions = new Map<string, SessionRecord>();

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
        text_kind: null,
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
      payload?: TransitionPayload,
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
      if (targetStatus === 'ready' && payload?.text_body !== undefined) {
        sessions.set(sessionId, {
          ...s,
          status: 'ready',
          text_body: payload.text_body ?? null,
          text_kind: payload.text_kind ?? 'plain',
          file_path: null,
          file_name: null,
          file_size: null,
          mime_type: null,
        });
      } else if (targetStatus === 'done' || targetStatus === 'cancelled') {
        sessions.set(sessionId, {
          ...s,
          status: targetStatus,
          text_body: null,
          text_kind: null,
        });
      } else {
        sessions.set(sessionId, { ...s, status: targetStatus });
      }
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
    async markStorageDeleted(sessionId: string) {
      const s = sessions.get(sessionId);
      if (!s) return false;
      sessions.set(sessionId, { ...s, text_body: null, text_kind: null });
      return true;
    },
    async getActiveStorageBytes() {
      return 0;
    },
    async countActiveSessions() {
      return sessions.size;
    },
    async checkRateLimit(_key: string, limit: number): Promise<RateLimitResult> {
      return { allowed: true, current_count: 1, limit_max: limit, retry_after_seconds: 600 };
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
    ipHashPepper: 'test-ip-hash-pepper-at-least-32-chars-long-002',
    trustedProxy: { trustCfConnectingIp: true },
    now: () => now,
  });

  async function pair() {
    const created = (await (
      await handler(new Request('https://api.example/functions/v1/sessions', { method: 'POST' }))
    ).json()) as { id: string; receiver_secret: string; join_token: string };
    const joined = (await (
      await handler(
        new Request(`https://api.example/functions/v1/sessions/${created.id}/join`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${created.join_token}` },
        }),
      )
    ).json()) as { sender_secret: string };
    return {
      sessionId: created.id,
      receiverSecret: created.receiver_secret,
      senderSecret: joined.sender_secret,
    };
  }

  return { handler, sessions, pair };
}

describe('server & client text validation', () => {
  it('accepts normal text, exactly 20,000 chars, Unicode, and emojis; rejects 20,001 chars', () => {
    expect(validateServerTextSubmission('plain', 'Hello lab PC').ok).toBe(true);
    expect(validateServerTextSubmission('plain', 'a'.repeat(MAX_TEXT_CHARS)).ok).toBe(true);

    const over = validateServerTextSubmission('plain', 'a'.repeat(MAX_TEXT_CHARS + 1));
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.status).toBe(413);

    const unicode = 'नमस्ते 😊🚀 C++ практическая';
    expect(validateServerTextSubmission('plain', unicode).ok).toBe(true);
    expect(validateTextSnippet(unicode, 'plain').ok).toBe(true);

    // 20,000 emojis counts as 20,000 Unicode code points, matching Postgres char_length
    expect(validateServerTextSubmission('plain', '😊'.repeat(MAX_TEXT_CHARS)).ok).toBe(true);
    expect(validateTextSnippet('😊'.repeat(MAX_TEXT_CHARS), 'plain').ok).toBe(true);
  });

  it('rejects dangerous URL schemes and accepts http/https links', () => {
    const dangerous = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
    ];
    for (const url of dangerous) {
      expect(isSafeHttpUrl(url)).toBe(false);
      expect(validateServerTextSubmission('link', url).ok).toBe(false);
      expect(validateTextSnippet(url, 'link').ok).toBe(false);
    }

    expect(isSafeHttpUrl('https://example.com/path?a=1')).toBe(true);
    expect(isSafeHttpUrl('http://localhost:5173/test')).toBe(true);
    expect(validateServerTextSubmission('link', 'https://example.com/cpp').ok).toBe(true);
  });
});

describe('POST /sessions/:id/text lifecycle & receiver-only access', () => {
  it('saves C++ code preserving whitespace, restricts access to receiver, and scrubs on Done', async () => {
    const h = createTextHarness();
    const { sessionId, receiverSecret, senderSecret } = await h.pair();
    const cppCode =
      '#include <iostream>\n\nint main() {\n\tstd::cout << "<script>alert(1)</script>\\n";\n    return 0;\n}';

    // Receiver cannot submit text (sender-only)
    const receiverPost = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/text`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${receiverSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text_kind: 'code', text_body: cppCode }),
      }),
    );
    expect(receiverPost.status).toBe(403);

    const submitRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}/text`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${senderSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text_kind: 'code', text_body: cppCode }),
      }),
    );
    expect(submitRes.status).toBe(200);

    // Receiver sees exact unmodified text_body and text_kind
    const recvStatus = (await (
      await h.handler(
        new Request(`https://api.example/functions/v1/sessions/${sessionId}`, {
          headers: { Authorization: `Bearer ${receiverSecret}` },
        }),
      )
    ).json()) as { text_body: string; text_kind: string };
    expect(recvStatus.text_body).toBe(cppCode);
    expect(recvStatus.text_kind).toBe('code');

    // Sender status never exposes text_body
    const sendStatus = (await (
      await h.handler(
        new Request(`https://api.example/functions/v1/sessions/${sessionId}`, {
          headers: { Authorization: `Bearer ${senderSecret}` },
        }),
      )
    ).json()) as Record<string, unknown>;
    expect(sendStatus['text_body']).toBeUndefined();

    // Done immediately scrubs text_body & text_kind from DB
    const doneRes = await h.handler(
      new Request(`https://api.example/functions/v1/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${receiverSecret}` },
      }),
    );
    expect(doneRes.status).toBe(200);
    expect(h.sessions.get(sessionId)?.text_body).toBeNull();
    expect(h.sessions.get(sessionId)?.text_kind).toBeNull();
  });
});

describe('TextDisplay XSS protection, safe links, whitespace, and Copy', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders HTML/script injection and C++ includes strictly as inert text', () => {
    const code = '#include <iostream>\n<script>alert(1)</script>\n  <img src=x onerror=alert(1)>';
    const { container } = render(<TextDisplay textBody={code} textKind="code" />);

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('code-display').textContent).toBe(code);
  });

  it('makes only HTTP/HTTPS links clickable with safe rel attributes and disables dangerous schemes', () => {
    const segments = parseSafeTextSegments('See https://example.com/a, and javascript:alert(1).');
    expect(segments.filter((s) => s.kind === 'link')).toEqual([
      { kind: 'link', href: 'https://example.com/a', label: 'https://example.com/a' },
    ]);

    const { unmount } = render(<TextDisplay textBody="https://example.com/docs" textKind="link" />);
    const link = screen.getByRole('link', { name: 'https://example.com/docs' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    unmount();

    render(<TextDisplay textBody="javascript:alert(1)" textKind="link" />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(
      screen.getByText(/Link disabled because its scheme is not HTTP or HTTPS/i),
    ).toBeInTheDocument();
  });

  it('copies text via Clipboard API and shows Copied confirmation', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(<TextDisplay textBody="int x = 42;" textKind="code" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('int x = 42;'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });
});
