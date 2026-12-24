import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Smartphone, Radio, X, RefreshCw, Upload } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { PrimaryButton } from '../components/common/PrimaryButton';
import { SecondaryButton } from '../components/common/SecondaryButton';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { ConfirmationDialog } from '../components/common/ConfirmationDialog';
import { Alert } from '../components/common/Alert';
import { ErrorBox } from '../components/common/ErrorBox';
import { QrPanel } from '../components/transfer/QrPanel';
import { MatchNumber } from '../components/transfer/MatchNumber';
import { Countdown } from '../components/transfer/Countdown';
import { useSubmitGuard } from '../hooks/useSubmitGuard';
import { useSessionPolling } from '../hooks/useSessionPolling';
import { getRuntimeConfig } from '../lib/runtimeConfig';
import {
  clearReceiverSession,
  loadReceiverSession,
  saveReceiverSession,
  type StoredReceiverSession,
} from '../lib/sessionStore';
import {
  ApiError,
  cancelSession,
  createSession,
  type ApiSessionStatus,
  type SessionStatusResponse,
} from '../services/sessionsApi';
import { buildQrJoinUrl, formatMatchNumber } from '../utils/qrLink';
import { PREVIEW_MATCH_NUMBER, PREVIEW_REMAINING_SECONDS } from '../data/mockStates';
import type { WaitingConnectionState } from '../types/transfer';

export interface ReceiveWaitingPageProps {
  connectionState?: WaitingConnectionState;
  /** Used only on the static `/receive/connected` design preview route. */
  previewMode?: boolean;
}

export function ReceiveWaitingPage({
  connectionState = 'waiting',
  previewMode = false,
}: ReceiveWaitingPageProps) {
  const navigate = useNavigate();
  const runtime = useMemo(() => getRuntimeConfig(), []);
  const didInitRef = useRef(false);
  const cancelGuard = useSubmitGuard();
  const createGuard = useSubmitGuard();

  const [session, setSession] = useState<StoredReceiverSession | null>(null);
  // Keep joinToken strictly in React memory while waiting; never persist it in storage.
  const [joinToken, setJoinToken] = useState<string | null>(null);
  const [status, setStatus] = useState<ApiSessionStatus>(
    previewMode ? (connectionState === 'connected' ? 'joined' : 'waiting') : 'waiting',
  );
  const [isCreating, setIsCreating] = useState<boolean>(!previewMode);
  const [apiError, setApiError] = useState<{ code: string; message: string } | null>(null);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  const startNewSession = useCallback(async () => {
    if (!runtime.ok) {
      setIsCreating(false);
      setApiError({ code: 'CONFIG_ERROR', message: runtime.message });
      return;
    }

    await createGuard.run(async () => {
      setIsCreating(true);
      setApiError(null);
      setJoinToken(null);
      clearReceiverSession();

      try {
        const created = await createSession({ apiBaseUrl: runtime.config.apiBaseUrl });
        const stored: StoredReceiverSession = {
          id: created.id,
          receiverSecret: created.receiver_secret,
          matchNumber: created.match_number,
          expiresAt: created.expires_at,
        };
        saveReceiverSession(stored);
        setSession(stored);
        setJoinToken(created.join_token);
        setStatus('waiting');
      } catch (error) {
        if (error instanceof ApiError) {
          setApiError({ code: error.code, message: error.message });
        } else {
          setApiError({
            code: 'NETWORK_ERROR',
            message: 'Could not create a receive session. Check your connection and try again.',
          });
        }
      } finally {
        setIsCreating(false);
      }
    });
  }, [createGuard, runtime]);

  useEffect(() => {
    if (previewMode || didInitRef.current) {
      return;
    }
    didInitRef.current = true;

    const existing = loadReceiverSession();
    if (existing) {
      setSession(existing);
      setIsCreating(false);
      return;
    }

    void startNewSession();
  }, [previewMode, startNewSession]);

  const handleStatusUpdate = useCallback(
    (update: SessionStatusResponse) => {
      setStatus(update.status);
      if (update.status !== 'waiting') {
        // Drop one-time join token from memory once a phone connects or session moves on.
        setJoinToken(null);
      }
      if (update.status === 'ready') {
        navigate('/receive/received');
      }
    },
    [navigate],
  );

  const handleTerminal = useCallback(
    (update: SessionStatusResponse) => {
      setJoinToken(null);
      clearReceiverSession();
      if (update.status === 'expired') {
        navigate('/error?type=expired');
      } else if (update.status === 'cancelled') {
        navigate('/error?type=cancelled');
      } else {
        navigate('/finished?role=receiver');
      }
    },
    [navigate],
  );

  const handleUnauthorized = useCallback(() => {
    setJoinToken(null);
    clearReceiverSession();
    setSession(null);
    setApiError({
      code: 'SESSION_UNAVAILABLE',
      message: 'This session is no longer available. Start a new session to show a fresh QR code.',
    });
  }, []);

  const polling = useSessionPolling({
    apiBaseUrl: runtime.ok ? runtime.config.apiBaseUrl : null,
    sessionId: session?.id ?? null,
    secret: session?.receiverSecret ?? null,
    intervalMs: runtime.ok ? runtime.config.pollIntervalMs : 2000,
    enabled: !previewMode && session !== null && !confirmCancelOpen,
    onUpdate: handleStatusUpdate,
    onTerminal: handleTerminal,
    onUnauthorized: handleUnauthorized,
  });

  function handleExpire() {
    setJoinToken(null);
    clearReceiverSession();
    navigate('/error?type=expired');
  }

  function handleConfirmCancel() {
    void cancelGuard.run(async () => {
      setConfirmCancelOpen(false);
      if (previewMode) {
        navigate('/error?type=cancelled');
        return;
      }

      if (session && runtime.ok) {
        try {
          await cancelSession(
            { apiBaseUrl: runtime.config.apiBaseUrl },
            session.id,
            session.receiverSecret,
          );
        } catch {
          // Even if the network dropped while cancelling, clear local credentials and exit cleanly.
        }
      }
      setJoinToken(null);
      clearReceiverSession();
      navigate('/error?type=cancelled');
    });
  }

  const qrValue =
    !previewMode && runtime.ok && session && joinToken && status === 'waiting'
      ? buildQrJoinUrl(runtime.config.appUrl, session.id, joinToken)
      : null;

  const matchDisplay = previewMode
    ? PREVIEW_MATCH_NUMBER
    : session
      ? formatMatchNumber(session.matchNumber)
      : '--';

  const expiresAtMs = previewMode ? undefined : session ? Date.parse(session.expiresAt) : undefined;

  const isPhoneConnected = status === 'joined' || status === 'uploading' || status === 'ready';

  return (
    <AppShell maxWidth="wide" backTo="/" showHost>
      <div className="flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {isPhoneConnected ? (
            <StatusIndicator
              tone="accent"
              icon={<Smartphone className="h-4 w-4" strokeWidth={1.75} />}
            >
              {status === 'uploading' ? 'Phone uploading' : 'Phone connected'}
            </StatusIndicator>
          ) : (
            <StatusIndicator tone="neutral" icon={<Radio className="h-4 w-4" strokeWidth={1.75} />}>
              {isCreating ? 'Creating session' : 'Waiting for phone'}
            </StatusIndicator>
          )}
          {previewMode ? (
            <Countdown secondsRemaining={PREVIEW_REMAINING_SECONDS} />
          ) : session && expiresAtMs !== undefined ? (
            <Countdown
              secondsRemaining={PREVIEW_REMAINING_SECONDS}
              expiresAtMs={expiresAtMs}
              live
              onExpire={handleExpire}
            />
          ) : null}
        </div>

        {polling.transientError ? (
          <Alert tone="warning" title="Connection hiccup">
            {polling.transientError} Retrying automatically.
          </Alert>
        ) : null}

        {apiError ? (
          <Card padding="lg">
            <ErrorBox
              code={apiError.code}
              title="Could not start receive session"
              message={apiError.message}
              nextStep="Check that the File Drop API is running and reachable, then try again."
              primaryActionLabel="Create new session"
              onPrimaryAction={() => void startNewSession()}
            />
          </Card>
        ) : (
          <Card padding="lg" aria-labelledby="waiting-title">
            <div className="grid items-center gap-8 md:grid-cols-[auto_1fr]">
              {previewMode ? (
                <QrPanel status="ready" />
              ) : isCreating ? (
                <QrPanel status="loading" />
              ) : qrValue ? (
                <QrPanel status="ready" qrValue={qrValue} />
              ) : (
                <QrPanel
                  status="empty"
                  caption={
                    isPhoneConnected
                      ? 'QR code closed because a phone is connected.'
                      : 'Refresh cleared the one-time QR token. Start a new session to show a fresh code.'
                  }
                />
              )}

              <div className="flex min-w-0 flex-col gap-6">
                <div>
                  <h1
                    id="waiting-title"
                    className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl"
                  >
                    {status === 'uploading'
                      ? 'Receiving your file'
                      : isPhoneConnected
                        ? 'Phone connected to this computer'
                        : 'Scan this code to send a file'}
                  </h1>
                  <p className="mt-2 text-base leading-6 text-ink-muted">
                    {isPhoneConnected
                      ? 'If you just scanned the code, verify the match number and send from your phone. If you did not, cancel this session right away.'
                      : 'Open your phone camera and point it at the QR code. Only one phone can join this session.'}
                  </p>
                </div>

                <MatchNumber matchNumber={matchDisplay} role="receiver" />

                {status === 'uploading' ? (
                  <Alert tone="info" title="Upload in progress">
                    <span className="inline-flex items-center gap-2">
                      <Upload className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      Keep this tab open until the file finishes uploading.
                    </span>
                  </Alert>
                ) : isPhoneConnected ? (
                  <Alert tone="info" title="Waiting for sender to upload">
                    This screen updates automatically every 2 seconds once the phone starts sending.
                  </Alert>
                ) : (
                  <ol className="list-decimal space-y-1.5 pl-5 text-base leading-6 text-ink-muted">
                    <li>Open the camera app on your phone.</li>
                    <li>Scan the QR code and tap the link.</li>
                    <li>Confirm the address matches this window and compare the match number.</li>
                  </ol>
                )}

                <div className="flex flex-col gap-3 border-t border-line pt-5 sm:flex-row">
                  <SecondaryButton
                    tone="danger"
                    disabled={cancelGuard.isSubmitting || isCreating}
                    onClick={() => setConfirmCancelOpen(true)}
                    icon={<X className="h-5 w-5" strokeWidth={1.75} />}
                  >
                    Cancel session
                  </SecondaryButton>
                  {!previewMode && !isPhoneConnected && !qrValue && !isCreating ? (
                    <PrimaryButton
                      size="lg"
                      isLoading={createGuard.isSubmitting}
                      loadingLabel="Creating..."
                      onClick={() => void startNewSession()}
                      icon={<RefreshCw className="h-5 w-5" strokeWidth={1.75} />}
                    >
                      Create new session
                    </PrimaryButton>
                  ) : null}
                </div>
              </div>
            </div>
          </Card>
        )}
      </div>

      <ConfirmationDialog
        open={confirmCancelOpen}
        title="Cancel this receive session?"
        description="Cancelling closes this QR code immediately. If a phone is connected, it will not be able to send a file."
        confirmLabel="Cancel session"
        cancelLabel="Keep session open"
        destructive
        isConfirming={cancelGuard.isSubmitting}
        onConfirm={handleConfirmCancel}
        onCancel={() => setConfirmCancelOpen(false)}
      />
    </AppShell>
  );
}
