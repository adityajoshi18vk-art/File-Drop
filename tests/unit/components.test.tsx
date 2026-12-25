import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrimaryButton } from '../../src/components/common/PrimaryButton';
import { SecondaryButton } from '../../src/components/common/SecondaryButton';
import { ErrorBox } from '../../src/components/common/ErrorBox';
import { ConfirmationDialog } from '../../src/components/common/ConfirmationDialog';
import { Countdown } from '../../src/components/transfer/Countdown';
import { UploadProgress } from '../../src/components/transfer/UploadProgress';
import { FilePicker } from '../../src/components/transfer/FilePicker';
import { useSubmitGuard } from '../../src/hooks/useSubmitGuard';
import { useFragmentToken } from '../../src/hooks/useFragmentToken';

describe('Button & duplicate submission guard', () => {
  it('disables PrimaryButton and sets aria-busy when loading', () => {
    const onClick = vi.fn();
    render(
      <PrimaryButton isLoading loadingLabel="Sending..." onClick={onClick}>
        Send file
      </PrimaryButton>,
    );
    const btn = screen.getByRole('button', { name: 'Sending...' });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('supports danger tone on SecondaryButton', () => {
    render(<SecondaryButton tone="danger">Cancel session</SecondaryButton>);
    expect(screen.getByRole('button', { name: 'Cancel session' })).toBeInTheDocument();
  });

  it('prevents duplicate execution inside useSubmitGuard', async () => {
    let resolveTask: (() => void) | undefined;
    const task = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveTask = () => resolve('done');
        }),
    );

    const { result } = renderHook(() => useSubmitGuard());

    let firstPromise!: Promise<string | undefined>;
    let secondPromise!: Promise<string | undefined>;

    act(() => {
      firstPromise = result.current.run(task);
      secondPromise = result.current.run(task);
    });

    expect(task).toHaveBeenCalledTimes(1);
    expect(await secondPromise).toBeUndefined();

    await act(async () => {
      resolveTask?.();
      await firstPromise;
    });

    expect(result.current.isSubmitting).toBe(false);
  });
});

describe('Countdown', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks down live and fires onExpire once at zero', () => {
    vi.useFakeTimers();
    const onExpire = vi.fn();
    render(<Countdown secondsRemaining={2} live onExpire={onExpire} />);

    expect(screen.getByText('Expires in 00:02')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText('Expires in 00:01')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText('Expired (00:00)')).toBeInTheDocument();
    expect(onExpire).toHaveBeenCalledTimes(1);
  });
});

describe('ErrorBox', () => {
  it('renders accessible alert with code, next step, and retry action', () => {
    const onRetry = vi.fn();
    render(
      <ErrorBox
        code="UPLOAD_FAILED"
        title="Upload failed"
        message="Connection dropped."
        nextStep="Tap Retry upload."
        primaryActionLabel="Retry upload"
        onPrimaryAction={onRetry}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('UPLOAD_FAILED');
    expect(screen.getByText(/Tap Retry upload/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry upload' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('UploadProgress states', () => {
  it('renders idle, uploading, error, and cancelled states', () => {
    const onRetry = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(<UploadProgress status="idle" percent={0} />);
    expect(screen.getByText('No upload in progress')).toBeInTheDocument();

    rerender(<UploadProgress status="uploading" percent={42} onCancel={onCancel} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '42');
    expect(screen.getAllByText('42%').length).toBeGreaterThanOrEqual(1);

    rerender(<UploadProgress status="error" percent={42} onRetry={onRetry} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry upload' }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<UploadProgress status="cancelled" percent={42} />);
    expect(screen.getByText('Upload cancelled')).toBeInTheDocument();
  });
});

describe('FilePicker', () => {
  it('passes selected and dropped files to onSelectFile', () => {
    const onSelectFile = vi.fn();
    const onRemoveFile = vi.fn();
    const { container } = render(
      <FilePicker selectedFile={null} onSelectFile={onSelectFile} onRemoveFile={onRemoveFile} />,
    );

    const input = container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    const file = new File(['hello'], 'lab.txt', { type: 'text/plain' });

    if (input) {
      fireEvent.change(input, { target: { files: [file] } });
    }
    expect(onSelectFile).toHaveBeenCalledWith(file);
  });

  it('calls onRemoveFile when remove button is clicked', () => {
    const onRemoveFile = vi.fn();
    render(
      <FilePicker
        selectedFile={{
          name: 'lab.pdf',
          sizeBytes: 2048,
          mimeType: 'application/pdf',
          extension: 'pdf',
        }}
        onSelectFile={vi.fn()}
        onRemoveFile={onRemoveFile}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Remove lab.pdf' }));
    expect(onRemoveFile).toHaveBeenCalledTimes(1);
  });
});

describe('ConfirmationDialog keyboard accessibility', () => {
  it('focuses safe action and closes on Escape', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    render(
      <ConfirmationDialog
        open
        title="Cancel session?"
        description="This closes the QR code."
        confirmLabel="Cancel session"
        cancelLabel="Keep open"
        destructive
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );

    const keepBtn = screen.getByRole('button', { name: 'Keep open' });
    expect(keepBtn).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe('useFragmentToken', () => {
  afterEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('extracts hash token, strips URL fragment immediately, and never uses localStorage', () => {
    window.history.replaceState(null, '', '/send#secret-join-token-123');

    const { result } = renderHook(() => useFragmentToken());

    expect(window.location.hash).toBe('');
    expect(window.localStorage.length).toBe(0);
    expect(result.current.hasToken).toBe(true);

    let consumed: string | null = null;
    act(() => {
      consumed = result.current.consumeToken();
    });

    expect(consumed).toBe('secret-join-token-123');
    expect(result.current.hasToken).toBe(false);
    expect(result.current.consumeToken()).toBeNull();
  });
});
