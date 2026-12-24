import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Clock, Home, RefreshCw } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { LinkButton } from '../components/common/Button';
import { PrimaryButton } from '../components/common/PrimaryButton';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { Alert } from '../components/common/Alert';
import { SafetyNotice } from '../components/transfer/SafetyNotice';
import { useSubmitGuard } from '../hooks/useSubmitGuard';
import { getRuntimeConfig } from '../lib/runtimeConfig';
import { clearReceiverSession, loadReceiverSession } from '../lib/sessionStore';
import { cancelSession } from '../services/sessionsApi';
import type { DeviceRole } from '../types/transfer';

type DeletionOutcome = 'confirmed' | 'pending' | 'uncertain';

export function FinishedPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const runtime = useMemo(() => getRuntimeConfig(), []);
  const retryGuard = useSubmitGuard();
  const role: DeviceRole = searchParams.get('role') === 'sender' ? 'sender' : 'receiver';
  const rawDeletion = searchParams.get('deletion');
  const [retryFailed, setRetryFailed] = useState(false);

  const deletionOutcome: DeletionOutcome =
    rawDeletion === 'uncertain' ? 'uncertain' : rawDeletion === 'pending' ? 'pending' : 'confirmed';

  const canRetryDeletion =
    role === 'receiver' &&
    deletionOutcome === 'uncertain' &&
    runtime.ok &&
    loadReceiverSession() !== null;

  function handleRetryDeletion() {
    const stored = loadReceiverSession();
    if (!stored || !runtime.ok) {
      setRetryFailed(true);
      return;
    }

    void retryGuard.run(async () => {
      setRetryFailed(false);
      try {
        const result = await cancelSession(
          { apiBaseUrl: runtime.config.apiBaseUrl },
          stored.id,
          stored.receiverSecret,
        );
        clearReceiverSession();
        setSearchParams({
          role: 'receiver',
          deletion: result.file_deleted ? 'confirmed' : 'pending',
        });
      } catch {
        setRetryFailed(true);
      }
    });
  }

  return (
    <AppShell>
      <div className="flex flex-1 flex-col justify-center gap-6 py-2 sm:py-6">
        <Card padding="lg" aria-labelledby="finished-title">
          <div className="flex flex-col gap-6">
            <div>
              {deletionOutcome === 'uncertain' ? (
                <StatusIndicator
                  tone="warning"
                  icon={<AlertTriangle className="h-4 w-4" strokeWidth={1.75} />}
                >
                  Deletion unconfirmed
                </StatusIndicator>
              ) : deletionOutcome === 'pending' ? (
                <StatusIndicator
                  tone="warning"
                  icon={<Clock className="h-4 w-4" strokeWidth={1.75} />}
                >
                  Cleanup scheduled
                </StatusIndicator>
              ) : (
                <StatusIndicator
                  tone="accent"
                  icon={<CheckCircle2 className="h-4 w-4" strokeWidth={1.75} />}
                >
                  Transfer complete
                </StatusIndicator>
              )}

              <h1
                id="finished-title"
                className="mt-4 text-2xl font-semibold tracking-tight text-ink"
              >
                {deletionOutcome === 'uncertain'
                  ? 'Could not confirm file deletion'
                  : deletionOutcome === 'pending'
                    ? 'Session closed; deletion is queued'
                    : role === 'receiver'
                      ? 'File deleted from the server'
                      : 'File sent and session closed'}
              </h1>

              <p className="mt-2 text-base leading-6 text-ink-muted">
                {deletionOutcome === 'uncertain'
                  ? 'The connection dropped before the server confirmed deletion. Do not assume the file is deleted yet; retry confirmation or wait for automatic expiry (within 10 minutes plus 1-minute cleanup).'
                  : deletionOutcome === 'pending'
                    ? 'The session is closed and can no longer be accessed. Temporary storage cleanup will retry deleting the file automatically within the next minute.'
                    : role === 'receiver'
                      ? 'The server confirmed this session is closed and the temporary file was deleted from storage.'
                      : 'The transfer finished and the session closed.'}
              </p>
            </div>

            {retryFailed ? (
              <Alert tone="warning" title="Still unable to reach the server">
                Check your connection and try again. Even without manual confirmation, automatic
                cleanup removes expired files after the session timer ends.
              </Alert>
            ) : null}

            <SafetyNotice variant="cleanup-reminder" />

            <div className="flex flex-col gap-3 sm:flex-row">
              {canRetryDeletion ? (
                <PrimaryButton
                  fullWidth
                  isLoading={retryGuard.isSubmitting}
                  loadingLabel="Checking..."
                  onClick={handleRetryDeletion}
                  icon={<RefreshCw className="h-5 w-5" strokeWidth={1.75} />}
                >
                  Retry deletion
                </PrimaryButton>
              ) : (
                <LinkButton
                  to="/"
                  variant="primary"
                  size="lg"
                  fullWidth
                  icon={<Home className="h-5 w-5" strokeWidth={1.75} />}
                >
                  Start another transfer
                </LinkButton>
              )}
              <LinkButton
                to={role === 'receiver' ? '/finished?role=sender' : '/finished?role=receiver'}
                variant="secondary"
                size="lg"
                fullWidth
              >
                {role === 'receiver' ? 'View phone state' : 'View PC state'}
              </LinkButton>
            </div>
          </div>
        </Card>
      </div>
    </AppShell>
  );
}
