import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReceiveReceivedPage } from '../../src/pages/ReceiveReceivedPage';
import { saveReceiverSession } from '../../src/lib/sessionStore';
import type { ReceiverStatusResponse } from '../../src/services/sessionsApi';

vi.mock('../../src/lib/runtimeConfig', () => ({
  getRuntimeConfig: () => ({
    ok: true,
    config: {
      supabaseUrl: 'https://example.supabase.co',
      apiBaseUrl: 'https://example.supabase.co/functions/v1',
      supabaseAnonKey: 'test-anon-key',
      appUrl: 'https://filedropvk.netlify.app',
    },
  }),
}));

function renderReceivedPage() {
  return render(
    <MemoryRouter initialEntries={['/receive/received']}>
      <Routes>
        <Route path="/receive/received" element={<ReceiveReceivedPage />} />
        <Route path="/error" element={<div data-testid="error-route">Error route</div>} />
        <Route path="/finished" element={<div data-testid="finished-route">Finished route</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

function seedReceiverSession(id: string) {
  saveReceiverSession({
    id,
    receiverSecret: 'RECEIVER_SECRET_VALUE_abcdefghijklmnopqrstuvwxyz12',
    matchNumber: 42,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
}

function mockStatusResponse(payload: ReceiverStatusResponse) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
}

describe('ReceiveReceivedPage transfer-type rendering', () => {
  afterEach(() => {
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('shows Text received badge, text warning, and hides file copy and download expiry for text transfers', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    seedReceiverSession(id);
    mockStatusResponse({
      id,
      role: 'receiver',
      status: 'ready',
      match_number: 42,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      phone_connected: true,
      can_download: false,
      file: null,
      text_body: 'Check notes at https://example.com/notes',
      text_kind: 'plain',
    });

    renderReceivedPage();

    expect(await screen.findByRole('heading', { name: 'Text received' })).toBeInTheDocument();
    expect(screen.getAllByText('Text received')).toHaveLength(2);
    expect(screen.queryByText('File received')).not.toBeInTheDocument();

    expect(
      screen.getByText('Review shared text before opening links or copying content.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Only open files you expect')).not.toBeInTheDocument();
    expect(screen.queryByText(/Check the file name and size/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Download links expire after 60 seconds/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download file' })).not.toBeInTheDocument();

    const safeLink = screen.getByRole('link', { name: 'https://example.com/notes' });
    expect(safeLink).toHaveAttribute('href', 'https://example.com/notes');
    expect(safeLink).toHaveAttribute('rel', 'noopener noreferrer nofollow');

    fireEvent.click(screen.getByRole('button', { name: 'Done and delete' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Close session and delete text?');
  });

  it('shows File received badge, file warning, and download expiry notice for file transfers', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    seedReceiverSession(id);
    mockStatusResponse({
      id,
      role: 'receiver',
      status: 'ready',
      match_number: 42,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      phone_connected: true,
      can_download: true,
      file: {
        name: 'sample.pdf',
        size: 12345,
        mime_type: 'application/pdf',
      },
      text_body: null,
      text_kind: null,
    });

    renderReceivedPage();

    expect(await screen.findByText('sample.pdf')).toBeInTheDocument();
    expect(screen.getByText('File received')).toBeInTheDocument();
    expect(screen.queryByText('Text received')).not.toBeInTheDocument();
    expect(screen.getByText('Only open files you expect')).toBeInTheDocument();
    expect(screen.getByText(/Check the file name and size/i)).toBeInTheDocument();
    expect(
      screen.queryByText('Review shared text before opening links or copying content.'),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Download links expire after 60 seconds/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download file' })).toBeInTheDocument();
  });

  it('renders HTML and script payloads as inert escaped text and disables unsafe link schemes', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const payload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    seedReceiverSession(id);
    mockStatusResponse({
      id,
      role: 'receiver',
      status: 'ready',
      match_number: 42,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      phone_connected: true,
      can_download: false,
      file: null,
      text_body: payload,
      text_kind: 'plain',
    });

    const { container, unmount } = renderReceivedPage();
    expect(await screen.findByTestId('plain-text-display')).toHaveTextContent(payload);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    unmount();

    const id2 = '33333333-3333-4333-8333-333333333334';
    seedReceiverSession(id2);
    mockStatusResponse({
      id: id2,
      role: 'receiver',
      status: 'ready',
      match_number: 42,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      phone_connected: true,
      can_download: false,
      file: null,
      text_body: 'javascript:alert(1)',
      text_kind: 'link',
    });

    renderReceivedPage();
    expect(
      await screen.findByText('Link disabled because its scheme is not HTTP or HTTPS.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /javascript:/i })).not.toBeInTheDocument();
  });

  it('does not leak stale UI when switching between file and text sessions', async () => {
    const fileId = '44444444-4444-4444-8444-444444444444';
    seedReceiverSession(fileId);
    mockStatusResponse({
      id: fileId,
      role: 'receiver',
      status: 'ready',
      match_number: 42,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      phone_connected: true,
      can_download: true,
      file: {
        name: 'first-session.pdf',
        size: 2048,
        mime_type: 'application/pdf',
      },
      text_body: null,
      text_kind: null,
    });

    const first = renderReceivedPage();
    expect(await screen.findByText('first-session.pdf')).toBeInTheDocument();
    expect(screen.getByText('Only open files you expect')).toBeInTheDocument();
    first.unmount();

    const textId = '55555555-5555-4555-8555-555555555555';
    seedReceiverSession(textId);
    mockStatusResponse({
      id: textId,
      role: 'receiver',
      status: 'ready',
      match_number: 42,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      phone_connected: true,
      can_download: false,
      file: null,
      text_body: 'second-session.pdf is just plain text',
      text_kind: 'plain',
    });

    renderReceivedPage();
    expect(await screen.findByText('second-session.pdf is just plain text')).toBeInTheDocument();
    expect(screen.getByText('Text received', { selector: 'h1' })).toBeInTheDocument();
    expect(screen.queryByText('first-session.pdf')).not.toBeInTheDocument();
    expect(screen.queryByText('Only open files you expect')).not.toBeInTheDocument();
    expect(screen.queryByText(/Download links expire after 60 seconds/i)).not.toBeInTheDocument();
  });

  it('handles loading and network error states without showing file or text warnings', async () => {
    const loadingId = '66666666-6666-4666-8666-666666666666';
    seedReceiverSession(loadingId);
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => undefined));

    const { unmount } = renderReceivedPage();
    expect(screen.getByText('Loading received content...')).toBeInTheDocument();
    expect(screen.queryByText('File received')).not.toBeInTheDocument();
    expect(screen.queryByText('Only open files you expect')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Review shared text before opening links or copying content.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Download links expire after 60 seconds/i)).not.toBeInTheDocument();
    unmount();

    const errorId = '77777777-7777-4777-8777-777777777777';
    seedReceiverSession(errorId);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));

    renderReceivedPage();
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Could not load received content');
    });
    expect(screen.queryByText('File received')).not.toBeInTheDocument();
    expect(screen.queryByText('Only open files you expect')).not.toBeInTheDocument();
    expect(screen.queryByText(/Download links expire after 60 seconds/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to receive' })).toBeInTheDocument();
  });
});
