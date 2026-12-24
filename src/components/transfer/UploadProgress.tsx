import { AlertCircle, Ban, RefreshCw, X } from 'lucide-react';
import { ProgressBar } from '../common/ProgressBar';
import { PrimaryButton } from '../common/PrimaryButton';
import { SecondaryButton } from '../common/SecondaryButton';
import { ErrorBox } from '../common/ErrorBox';

export type UploadProgressStatus = 'idle' | 'uploading' | 'error' | 'cancelled';

export interface UploadProgressProps {
  status: UploadProgressStatus;
  percent: number;
  errorMessage?: string;
  onCancel?: () => void;
  onRetry?: () => void;
  isBusy?: boolean;
}

export function UploadProgress({
  status,
  percent,
  errorMessage,
  onCancel,
  onRetry,
  isBusy = false,
}: UploadProgressProps) {
  if (status === 'idle') {
    return (
      <div className="rounded-[10px] border border-dashed border-line-strong bg-canvas p-5 text-center">
        <p className="text-base font-medium text-ink">No upload in progress</p>
        <p className="mt-1 text-sm text-ink-muted">
          Choose a file on Compose to begin a transfer when the backend is connected.
        </p>
      </div>
    );
  }

  if (status === 'cancelled') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-start gap-3 rounded-[10px] border border-line bg-canvas p-4"
      >
        <Ban
          className="mt-0.5 h-5 w-5 shrink-0 text-ink-muted"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <div>
          <p className="text-base font-medium text-ink">Upload cancelled</p>
          <p className="mt-1 text-sm text-ink-muted">
            No file was sent to the computer. Start a new session when ready.
          </p>
        </div>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="flex flex-col gap-4">
        <ProgressBar value={percent} label="Stopped at" />
        <ErrorBox
          code="UPLOAD_INTERRUPTED"
          title="Upload paused before finishing"
          message={
            errorMessage ??
            'Your connection dropped before the full file arrived. The computer did not receive an incomplete file.'
          }
          nextStep="Check your connection and tap Retry upload while the session timer is running."
        />
        <div className="flex flex-col gap-3">
          {onRetry ? (
            <PrimaryButton
              isLoading={isBusy}
              loadingLabel="Retrying..."
              onClick={onRetry}
              fullWidth
              icon={<RefreshCw className="h-5 w-5" strokeWidth={1.75} />}
            >
              Retry upload
            </PrimaryButton>
          ) : null}
          {onCancel ? (
            <SecondaryButton
              tone="danger"
              disabled={isBusy}
              onClick={onCancel}
              fullWidth
              icon={<X className="h-5 w-5" strokeWidth={1.75} />}
            >
              Cancel upload
            </SecondaryButton>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ProgressBar value={percent} label="Upload progress" />
      <p
        className="flex items-center gap-2 text-sm text-ink-muted"
        role="status"
        aria-live="polite"
      >
        <AlertCircle
          className="h-4 w-4 shrink-0 text-accent"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <span>Keep this page open until the upload reaches 100%.</span>
      </p>
      {onCancel ? (
        <SecondaryButton
          tone="danger"
          disabled={isBusy}
          onClick={onCancel}
          fullWidth
          icon={<X className="h-5 w-5" strokeWidth={1.75} />}
        >
          Cancel upload
        </SecondaryButton>
      ) : null}
    </div>
  );
}
