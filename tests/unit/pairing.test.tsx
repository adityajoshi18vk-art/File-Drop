import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildQrJoinUrl, formatMatchNumber, parseAndStripJoinLink } from '../../src/utils/qrLink';
import {
  clearReceiverSession,
  clearSenderSession,
  loadReceiverSession,
  loadSenderSession,
  saveReceiverSession,
  saveSenderSession,
} from '../../src/lib/sessionStore';
import { QrCode } from '../../src/components/transfer/QrCode';
import { useSessionPolling } from '../../src/hooks/useSessionPolling';
import { ReceiveWaitingPage } from '../../src/pages/ReceiveWaitingPage';
import { SendComposePage } from '../../src/pages/SendComposePage';

const MOCK_ENV = {
  VITE_APP_NAME: 'File Drop',
  VITE_APP_URL: 'https://filedrop.example',
  VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
  VITE_SUPABASE_ANON_KEY: 'test-anon-key',
  VITE_API_BASE_URL: 'http://127.0.0.1:54321/functions/v1',
  VITE_POLL_INTERVAL_MS: '2000',
};

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const VALID_TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN123';
const RECEIVER_SECRET = 'RECEIVER_SECRET_VALUE_abcdefghijklmnopqrstuvwxyz';
const SENDER_SECRET = 'SENDER_SECRET_VALUE_abcdefghijklmnopqrstuvwxyz12';

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('QR link security', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('places session id in query and join token strictly in fragment', () => {
    const url = buildQrJoinUrl('https://filedrop.example/', SESSION_ID, VALID_TOKEN);
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://filedrop.example');
    expect(parsed.pathname).toBe('/send');
    expect(parsed.searchParams.get('s')).toBe(SESSION_ID);
    expect(parsed.hash).toBe(`#${VALID_TOKEN}`);
    expect(parsed.search).not.toContain(VALID_TOKEN);
  });

  it('extracts join link and immediately strips query and fragment from history', () => {
    window.history.replaceState(null, '', `/send?s=${SESSION_ID}#${VALID_TOKEN}`);
    const result = parseAndStripJoinLink(window.location);

    expect(result).toEqual({
      kind: 'valid',
      sessionId: SESSION_ID,
      joinToken: VALID_TOKEN,
    });
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('');
  });

  it('rejects join tokens passed in query parameters', () => {
    window.history.replaceState(null, '', `/send?s=${SESSION_ID}&token=${VALID_TOKEN}`);
    const result = parseAndStripJoinLink(window.location);
    expect(result).toEqual({ kind: 'invalid', reason: 'token_in_query' });
    expect(window.location.search).toBe('');
  });

  it('zero-pads two-digit match numbers', () => {
    expect(formatMatchNumber(0)).toBe('00');
    expect(formatMatchNumber(7)).toBe('07');
    expect(formatMatchNumber(47)).toBe('47');
  });
});

describe('sessionStorage persistence (never localStorage)', () => {
  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it('saves, loads, expires, and clears receiver/sender sessions strictly in sessionStorage', () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 10_000).toISOString();

    saveReceiverSession({
      id: SESSION_ID,
      receiverSecret: RECEIVER_SECRET,
      matchNumber: 7,
      expiresAt: future,
    });
    expect(window.localStorage.length).toBe(0);
    expect(loadReceiverSession()?.receiverSecret).toBe(RECEIVER_SECRET);

    saveSenderSession({
      id: SESSION_ID,
      senderSecret: SENDER_SECRET,
      matchNumber: 7,
      expiresAt: future,
      matchVerified: false,
    });
    expect(window.localStorage.length).toBe(0);
    expect(loadSenderSession()?.matchVerified).toBe(false);

    // Expired entries are evicted automatically
    saveSenderSession({
      id: SESSION_ID,
      senderSecret: SENDER_SECRET,
      matchNumber: 7,
      expiresAt: past,
      matchVerified: true,
    });
    expect(loadSenderSession()).toBeNull();

    clearReceiverSession();
    clearSenderSession();
    expect(loadReceiverSession()).toBeNull();
  });
});

describe('QrCode browser rendering', () => {
  it('generates an <img> PNG data URL without using raw HTML injection', async () => {
    render(<QrCode value={`https://filedrop.example/send?s=${SESSION_ID}#${VALID_TOKEN}`} />);
    const img = await screen.findByRole('img', { name: /QR code to join/i });
    expect(img).toHaveAttribute('src', expect.stringMatching(/^data:image\/png;base64,/));
  });
});

describe('useSessionPolling lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('polls on interval, pauses when hidden, resumes when visible, and stops on terminal state', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const onTerminal = vi.fn();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      callCount += 1;
      return mockJsonResponse({
        id: SESSION_ID,
        role: 'receiver',
        status: callCount >= 3 ? 'cancelled' : 'waiting',
        match_number: 47,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        phone_connected: false,
        can_download: false,
        file: null,
        text_body: null,
      });
    });

    renderHook(() =>
      useSessionPolling({
        apiBaseUrl: 'http://127.0.0.1:54321/functions/v1',
        sessionId: SESSION_ID,
        secret: RECEIVER_SECRET,
        intervalMs: 2000,
        enabled: true,
        onTerminal,
      }),
    );

    // Initial immediate poll
    await act(async () => {
      await Promise.resolve();
    });
    expect(callCount).toBe(1);

    // Hide tab -> polling pauses
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(6000);
    });
    expect(callCount).toBe(1);

    // Show tab -> resumes immediately
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(callCount).toBe(2);

    // Next tick hits terminal status -> stops further polling
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(callCount).toBe(3);
    expect(onTerminal).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(callCount).toBe(3);
  });

  it('prevents overlapping requests and recovers from transient network errors', async () => {
    vi.useFakeTimers();
    let resolveSlow: ((value: Response) => void) | undefined;
    let calls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.reject(new TypeError('offline'));
    });

    const { result } = renderHook(() =>
      useSessionPolling({
        apiBaseUrl: 'http://127.0.0.1:54321/functions/v1',
        sessionId: SESSION_ID,
        secret: RECEIVER_SECRET,
        intervalMs: 2000,
        enabled: true,
      }),
    );

    // While first request is still pending, another interval tick must not overlap
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect(calls).toBe(1);

    await act(async () => {
      resolveSlow?.(
        mockJsonResponse({
          id: SESSION_ID,
          role: 'receiver',
          status: 'waiting',
          match_number: 47,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          phone_connected: false,
          can_download: false,
          file: null,
          text_body: null,
        }),
      );
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toBe(2);
    expect(result.current.transientError).toMatch(/Could not reach File Drop/i);
  });
});

describe('Receive & Send live API integration flows', () => {
  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function stubEnv() {
    for (const [key, value] of Object.entries(MOCK_ENV)) {
      vi.stubEnv(key, value);
    }
  }

  it('creates a session on Receive, renders QR, updates when phone joins, and stores secret only in sessionStorage', async () => {
    stubEnv();
    const future = new Date(Date.now() + 600_000).toISOString();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/sessions')) {
        return mockJsonResponse(
          {
            id: SESSION_ID,
            receiver_secret: RECEIVER_SECRET,
            join_token: VALID_TOKEN,
            match_number: 7,
            status: 'waiting',
            expires_at: future,
          },
          201,
        );
      }
      return mockJsonResponse({
        id: SESSION_ID,
        role: 'receiver',
        status: 'joined',
        match_number: 7,
        expires_at: future,
        phone_connected: true,
        can_download: false,
        file: null,
        text_body: null,
      });
    });

    render(
      <MemoryRouter initialEntries={['/receive']}>
        <Routes>
          <Route path="/receive" element={<ReceiveWaitingPage />} />
          <Route path="/error" element={<div>Error screen</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('07')).toBeInTheDocument();
    expect(await screen.findByText('Phone connected')).toBeInTheDocument();
    expect(loadReceiverSession()?.receiverSecret).toBe(RECEIVER_SECRET);
    expect(window.localStorage.length).toBe(0);
  });

  it('exchanges join token on Send, strips fragment, enforces match verification, and detects occupied session', async () => {
    stubEnv();
    const future = new Date(Date.now() + 600_000).toISOString();
    window.history.replaceState(null, '', `/send?s=${SESSION_ID}#${VALID_TOKEN}`);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/join')) {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${VALID_TOKEN}`);
        return mockJsonResponse({
          id: SESSION_ID,
          sender_secret: SENDER_SECRET,
          match_number: 47,
          status: 'joined',
          expires_at: future,
        });
      }
      return mockJsonResponse({
        id: SESSION_ID,
        role: 'sender',
        status: 'joined',
        match_number: 47,
        expires_at: future,
        can_download: false,
        file: null,
      });
    });

    render(
      <MemoryRouter initialEntries={['/send']}>
        <Routes>
          <Route path="/send" element={<SendComposePage />} />
          <Route path="/error" element={<div>Error screen</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByLabelText('Match number 4 7')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('');
    expect(loadSenderSession()?.senderSecret).toBe(SENDER_SECRET);
    expect(window.localStorage.length).toBe(0);

    const sendButton = screen.getByRole('button', { name: 'Send file' });
    expect(sendButton).toBeDisabled();

    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(sendButton).toBeEnabled());
    expect(loadSenderSession()?.matchVerified).toBe(true);

    // Mismatch button prompts confirmation before cancelling
    fireEvent.click(screen.getByRole('button', { name: 'The numbers do not match' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Numbers do not match?');
  });

  it('navigates to occupied error when a second phone tries to join a used QR', async () => {
    stubEnv();
    window.history.replaceState(null, '', `/send?s=${SESSION_ID}#${VALID_TOKEN}`);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse(
        { error: 'SESSION_ALREADY_JOINED', message: 'Another phone has already joined.' },
        409,
      ),
    );

    render(
      <MemoryRouter initialEntries={['/send']}>
        <Routes>
          <Route path="/send" element={<SendComposePage />} />
          <Route path="/error" element={<div>Occupied error view</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Occupied error view')).toBeInTheDocument();
    expect(loadSenderSession()).toBeNull();
  });
});
