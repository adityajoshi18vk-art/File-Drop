import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Upload, AlertCircle, Clock } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { ErrorBox } from '../components/common/ErrorBox';
import { ConfirmationDialog } from '../components/common/ConfirmationDialog';
import { FileDetails } from '../components/transfer/FileDetails';
import { Countdown } from '../components/transfer/Countdown';
import { UploadProgress, type UploadProgressStatus } from '../components/transfer/UploadProgress';
import { useSubmitGuard } from '../hooks/useSubmitGuard';
import {
  PREVIEW_FILE,
  PREVIEW_REMAINING_SECONDS,
  PREVIEW_UPLOAD_PERCENT,
} from '../data/mockStates';

export function SendSendingPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const stateParam = searchParams.get('state');
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const retryGuard = useSubmitGuard();

  const status: UploadProgressStatus =
    stateParam === 'uploading'
      ? 'uploading'
      : stateParam === 'retryable-error'
        ? 'error'
        : stateParam === 'cancelled'
          ? 'cancelled'
          : 'idle';

  function handleRetry() {
    void retryGuard.run(() => {
      setRetryNotice(
        'Upload retry requires the live backend API, which is not connected yet. No file was uploaded.',
      );
    });
  }

  function handleConfirmCancel() {
    setConfirmCancelOpen(false);
    navigate('/error?type=cancelled');
  }

  return (
    <AppShell backTo="/send" backLabel="Back to compose">
      <div className="flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {status === 'error' ? (
            <StatusIndicator
              tone="error"
              icon={<AlertCircle className="h-4 w-4" strokeWidth={1.75} />}
            >
              Upload interrupted
            </StatusIndicator>
          ) : status === 'uploading' ? (
            <StatusIndicator tone="accent" icon={<Upload className="h-4 w-4" strokeWidth={1.75} />}>
              Uploading (preview)
            </StatusIndicator>
          ) : (
            <StatusIndicator tone="neutral" icon={<Clock className="h-4 w-4" strokeWidth={1.75} />}>
              No active upload
            </StatusIndicator>
          )}
          <Countdown secondsRemaining={PREVIEW_REMAINING_SECONDS} />
        </div>

        <Card padding="lg" aria-labelledby="sending-title">
          <div className="flex flex-col gap-6">
            <div>
              <h1 id="sending-title" className="text-2xl font-semibold tracking-tight text-ink">
                {status === 'error'
                  ? 'Upload paused before finishing'
                  : status === 'uploading'
                    ? 'Sending your file'
                    : status === 'cancelled'
                      ? 'Upload cancelled'
                      : 'Ready to upload'}
              </h1>
              <p className="mt-2 text-base leading-6 text-ink-muted">
                {status === 'idle'
                  ? 'No real upload is active. Open Compose to pick and validate a file locally.'
                  : 'This screen demonstrates the upload progress states using sample data.'}
              </p>
            </div>

            {status !== 'idle' ? <FileDetails file={PREVIEW_FILE} /> : null}

            <UploadProgress
              status={status}
              percent={status === 'idle' ? 0 : PREVIEW_UPLOAD_PERCENT}
              isBusy={retryGuard.isSubmitting}
              onRetry={status === 'error' ? handleRetry : undefined}
              onCancel={
                status === 'uploading' || status === 'error'
                  ? () => setConfirmCancelOpen(true)
                  : undefined
              }
            />

            {retryNotice ? (
              <ErrorBox
                code="BACKEND_NOT_CONNECTED"
                title="Retry unavailable in preview mode"
                message={retryNotice}
                nextStep="Connect the backend API to test live uploads and retries."
              />
            ) : null}
          </div>
        </Card>
      </div>

      <ConfirmationDialog
        open={confirmCancelOpen}
        title="Cancel this upload?"
        description="Stopping the upload discards the incomplete file. The computer will not receive it."
        confirmLabel="Cancel upload"
        cancelLabel="Keep uploading"
        destructive
        onConfirm={handleConfirmCancel}
        onCancel={() => setConfirmCancelOpen(false)}
      />
    </AppShell>
  );
}
