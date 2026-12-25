import { useCallback, useId, useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, Loader2, ShieldAlert } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { PrimaryButton } from '../components/common/PrimaryButton';
import { SecondaryButton } from '../components/common/SecondaryButton';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { ErrorBox } from '../components/common/ErrorBox';
import { MatchNumber } from '../components/transfer/MatchNumber';
import { Countdown } from '../components/transfer/Countdown';
import { useSubmitGuard } from '../hooks/useSubmitGuard';
import { useSessionPolling } from '../hooks/useSessionPolling';
import { getRuntimeConfig } from '../lib/runtimeConfig';
import {
  clearReceiverSession,
  saveReceiverSession,
  type StoredReceiverSession,
} from '../lib/sessionStore';
import { ApiError, claimByCode, type SessionStatusResponse } from '../services/sessionsApi';
import { formatMatchNumber } from '../utils/qrLink';

export function CollectCodePage() {
  const navigate = useNavigate();
  const runtime = useMemo(() => getRuntimeConfig(), []);
  const codeInputId = useId();
  const errorId = useId();
  const submitGuard = useSubmitGuard();

  const [code, setCode] = useState('');
  const [claimed, setClaimed] = useState<
    (StoredReceiverSession & { claimExpiresAt: string }) | null
  >(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);

  const handleStatusUpdate = useCallback(
    (update: SessionStatusResponse) => {
      if (update.status === 'ready') {
        navigate('/receive/received');
      }
    },
    [navigate],
  );

  const handleTerminal = useCallback(
    (update: SessionStatusResponse) => {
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

  useSessionPolling({
    apiBaseUrl: runtime.ok ? runtime.config.apiBaseUrl : null,
    sessionId: claimed?.id ?? null,
    secret: claimed?.receiverSecret ?? null,
    intervalMs: runtime.ok ? runtime.config.pollIntervalMs : 2000,
    enabled: claimed !== null,
    onUpdate: handleStatusUpdate,
    onTerminal: handleTerminal,
    onUnauthorized: () => {
      clearReceiverSession();
      setClaimed(null);
      setError({
        code: 'INVALID_OR_EXPIRED_CODE',
        message: 'This claim is no longer active. Ask the phone owner to check their screen.',
      });
    },
  });

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const cleaned = code.replace(/\D/g, '');
    if (cleaned.length !== 6) {
      setError({ code: 'INVALID_CODE', message: 'Enter the 6-digit code shown on your phone.' });
      return;
    }

    if (!runtime.ok) {
      setError({ code: 'CONFIG_ERROR', message: runtime.message });
      return;
    }

    void submitGuard.run(async () => {
      setError(null);
      try {
        const result = await claimByCode({ apiBaseUrl: runtime.config.apiBaseUrl }, cleaned);
        const stored: StoredReceiverSession = {
          id: result.id,
          receiverSecret: result.receiver_secret,
          matchNumber: result.match_number,
          expiresAt: result.expires_at,
        };
        saveReceiverSession(stored);
        setClaimed({ ...stored, claimExpiresAt: result.claim_expires_at });
        setCode('');
      } catch (err) {
        if (err instanceof ApiError) {
          setError({ code: err.code, message: err.message });
        } else {
          setError({
            code: 'NETWORK_ERROR',
            message: 'Could not reach File Drop. Check your connection and try again.',
          });
        }
      }
    });
  }

  if (claimed) {
    return (
      <AppShell backTo="/" showHost>
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <StatusIndicator
              tone="warning"
              icon={
                <Loader2
                  className="h-4 w-4 animate-spin motion-reduce:animate-none"
                  strokeWidth={1.75}
                />
              }
            >
              Waiting for phone approval
            </StatusIndicator>
            <Countdown
              secondsRemaining={120}
              expiresAtMs={Date.parse(claimed.claimExpiresAt)}
              live
              onExpire={() => {
                clearReceiverSession();
                navigate('/error?type=expired');
              }}
            />
          </div>

          <Card padding="lg" aria-labelledby="awaiting-approval-title">
            <div className="flex flex-col gap-6">
              <div>
                <h1
                  id="awaiting-approval-title"
                  className="text-2xl font-semibold tracking-tight text-ink"
                >
                  Approve this computer on your phone
                </h1>
                <p className="mt-2 text-base leading-6 text-ink-muted">
                  Check your phone screen and tap Approve download. No file details or download link
                  are shown until the phone approves this computer.
                </p>
              </div>

              <MatchNumber matchNumber={formatMatchNumber(claimed.matchNumber)} role="receiver" />

              <SecondaryButton
                tone="ghost"
                fullWidth
                onClick={() => {
                  clearReceiverSession();
                  setClaimed(null);
                }}
              >
                Enter a different code
              </SecondaryButton>
            </div>
          </Card>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell backTo="/" showHost>
      <div className="flex flex-1 flex-col justify-center gap-6 py-2 sm:py-6">
        <Card padding="lg" aria-labelledby="collect-title">
          <form onSubmit={handleSubmit} className="flex flex-col gap-6" noValidate>
            <div>
              <StatusIndicator
                tone="neutral"
                icon={<KeyRound className="h-4 w-4" strokeWidth={1.75} />}
              >
                Collect with code
              </StatusIndicator>
              <h1
                id="collect-title"
                className="mt-4 text-2xl font-semibold tracking-tight text-ink"
              >
                Enter the 6-digit collection code
              </h1>
              <p className="mt-2 text-base leading-6 text-ink-muted">
                After entering the code, keep your phone open to approve this computer before
                downloading.
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <label htmlFor={codeInputId} className="text-base font-medium text-ink">
                Collection code
              </label>
              <input
                id={codeInputId}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                disabled={submitGuard.isSubmitting}
                onChange={(event) => {
                  setCode(event.target.value.replace(/\D/g, '').slice(0, 6));
                  if (error) setError(null);
                }}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                placeholder="000000"
                className="tabular-nums min-h-14 w-full rounded-[10px] border border-line-strong bg-canvas px-4 text-center font-mono text-3xl font-semibold tracking-[0.25em] text-ink placeholder:text-ink-muted/50 focus:border-accent focus:outline-none disabled:opacity-60"
              />
            </div>

            {error ? (
              <ErrorBox
                id={errorId}
                code={error.code}
                title="Could not claim this code"
                message={error.message}
                nextStep="Double-check the digits on your phone. Codes expire after 10 minutes and allow one claim."
              />
            ) : null}

            <PrimaryButton
              type="submit"
              fullWidth
              isLoading={submitGuard.isSubmitting}
              loadingLabel="Checking code..."
              icon={<ShieldAlert className="h-5 w-5" strokeWidth={1.75} />}
            >
              Request approval
            </PrimaryButton>
          </form>
        </Card>
      </div>
    </AppShell>
  );
}
