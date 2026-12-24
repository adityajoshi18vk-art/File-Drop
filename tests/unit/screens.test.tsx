import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReceiveWaitingPage } from '../../src/pages/ReceiveWaitingPage';
import { ReceiveReceivedPage } from '../../src/pages/ReceiveReceivedPage';
import { SendComposePage } from '../../src/pages/SendComposePage';
import { SendSendingPage } from '../../src/pages/SendSendingPage';
import { FinishedPage } from '../../src/pages/FinishedPage';
import { ErrorPage } from '../../src/pages/ErrorPage';
import { saveSenderSession } from '../../src/lib/sessionStore';
import { ERROR_STATE_LIST } from '../../src/data/mockStates';

function renderAt(path: string, element: React.ReactElement) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={element} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('File Drop screens', () => {
  afterEach(() => {
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('renders Waiting (PC) preview mode and asks for confirmation before cancelling', () => {
    renderAt('/receive', <ReceiveWaitingPage connectionState="waiting" previewMode />);
    expect(screen.getByText('Waiting for phone')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /QR code preview placeholder/i })).toBeInTheDocument();
    expect(screen.getByText('47')).toBeInTheDocument();
    expect(screen.getByText(/not a password or security code/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel session' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Cancel this receive session?');
    fireEvent.click(screen.getByRole('button', { name: 'Keep session open' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('renders Waiting (PC) connected preview state', () => {
    renderAt('/receive/connected', <ReceiveWaitingPage connectionState="connected" previewMode />);
    expect(screen.getByText('Phone connected')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Phone connected to this computer' }),
    ).toBeInTheDocument();
  });

  it('renders Received (PC) without faking downloads and confirms Done', () => {
    renderAt('/receive/received', <ReceiveReceivedPage />);
    expect(screen.getByText('cpp-practical-04-questions.pdf')).toBeInTheDocument();
    expect(screen.getByText('Only open files you expect')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Download file' }));
    expect(screen.getByRole('alert')).toHaveTextContent('BACKEND_NOT_CONNECTED');

    fireEvent.click(screen.getByRole('button', { name: 'Done and delete' }));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Close session and delete file?');
  });

  it('shows scan prompt on Compose when no session is paired', () => {
    renderAt('/send', <SendComposePage />);
    expect(
      screen.getByRole('heading', { name: 'Scan the QR code on the computer' }),
    ).toBeInTheDocument();
  });

  it('handles empty submit, invalid file, valid file notice, and text mode on paired Compose', () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => undefined));
    saveSenderSession({
      id: '11111111-1111-4111-8111-111111111111',
      senderSecret: 'SENDER_SECRET_VALUE_abcdefghijklmnopqrstuvwxyz12',
      matchNumber: 47,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      matchVerified: true,
    });

    const { container } = renderAt('/send', <SendComposePage />);
    expect(screen.getByText('Select a file from this device')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Send file' }));
    expect(screen.getByRole('alert')).toHaveTextContent('EMPTY_SELECTION');

    const fileInput = container.querySelector('input[type="file"]');
    expect(fileInput).not.toBeNull();
    if (fileInput) {
      fireEvent.change(fileInput, {
        target: { files: [new File(['MZ'], 'program.exe', { type: 'application/octet-stream' })] },
      });
    }
    expect(screen.getByRole('alert')).toHaveTextContent('UNSUPPORTED_FILE_TYPE');

    if (fileInput) {
      fireEvent.change(fileInput, {
        target: { files: [new File(['%PDF'], 'practical.pdf', { type: 'application/pdf' })] },
      });
    }
    expect(screen.getByText('practical.pdf')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Text or code' }));
    expect(screen.getByLabelText('Text, link, or code snippet')).toBeInTheDocument();
  });

  it('renders Sending idle, uploading preview, and retryable failure honestly', () => {
    const { unmount } = renderAt('/send/sending', <SendSendingPage />);
    expect(screen.getByText('No upload in progress')).toBeInTheDocument();
    unmount();

    const { unmount: unmountUploading } = renderAt(
      '/send/sending?state=uploading',
      <SendSendingPage />,
    );
    expect(screen.getByRole('progressbar', { name: 'Upload progress' })).toHaveAttribute(
      'aria-valuenow',
      '64',
    );
    unmountUploading();

    renderAt('/send/sending?state=retryable-error', <SendSendingPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry upload' }));
    expect(screen.getByText('Retry unavailable in preview mode')).toBeInTheDocument();
  });

  it('renders Finished screen honestly for confirmed, pending, and uncertain deletion states', () => {
    const { unmount } = renderAt('/finished?role=receiver', <FinishedPage />);
    expect(
      screen.getByRole('heading', { name: 'File deleted from the server' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Empty the Recycle Bin or Trash/i)).toBeInTheDocument();
    unmount();

    const { unmount: unmountPending } = renderAt(
      '/finished?role=receiver&deletion=pending',
      <FinishedPage />,
    );
    expect(
      screen.getByRole('heading', { name: 'Session closed; deletion is queued' }),
    ).toBeInTheDocument();
    unmountPending();

    renderAt('/finished?role=receiver&deletion=uncertain', <FinishedPage />);
    expect(
      screen.getByRole('heading', { name: 'Could not confirm file deletion' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Do not assume the file is deleted yet/i)).toBeInTheDocument();
  });

  it.each(ERROR_STATE_LIST)('renders error state: $kind', (errorDef) => {
    renderAt(`/error?type=${errorDef.kind}`, <ErrorPage />);
    const alertCard = screen.getByRole('alert');
    expect(within(alertCard).getByRole('heading', { name: errorDef.title })).toBeInTheDocument();
    expect(within(alertCard).getByText(errorDef.code)).toBeInTheDocument();
    expect(
      within(alertCard).getByRole('link', { name: errorDef.primaryActionLabel }),
    ).toBeInTheDocument();
  });
});
