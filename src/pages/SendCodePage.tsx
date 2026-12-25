import { useCallback, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, KeyRound, ShieldAlert, Upload, X } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { PrimaryButton } from '../components/common/PrimaryButton';
import { SecondaryButton } from '../components/common/SecondaryButton';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { ErrorBox } from '../components/common/ErrorBox';
import { FilePicker } from '../components/transfer/FilePicker';
import { FileDetails } from '../components/transfer/FileDetails';
import { UploadProgress } from '../components/transfer/UploadProgress';
import { MatchNumber } from '../components/transfer/MatchNumber';
import { Countdown } from '../components/transfer/Countdown';
import { useSubmitGuard } from '../hooks/useSubmitGuard';
import { useSessionPolling } from '../hooks/useSessionPolling';
import { getRuntimeConfig } from '../lib/runtimeConfig';
import { validateSelectedFile, type ValidationFailure } from '../lib/validation';
import {
  ApiError,
  completeUpload,
  createCodeSession,
  decideCodeClaim,
  requestUploadUrl,
  uploadFileDirect,
  type SessionStatusResponse,
} from '../services/sessionsApi';
import { formatMatchNumber } from '../utils/qrLink';
import type { PreviewFile } from '../types/transfer';

interface ActiveCodeSession {
  id: string;
  senderSecret: string;
  matchNumber: number;
  collectionCode: string;
  expiresAt: string;
  claimExpiresAt: string | null;
}

export function SendCodePage() {
  const navigate = useNavigate();
  const runtime = useMemo(() => getRuntimeConfig(), []);
  const submitGuard = useSubmitGuard();
  const decisionGuard = useSubmitGuard();
  const uploadAbortRef = useRef<AbortController | null>(null);

  const [selectedFile, setSelectedFile] = useState<PreviewFile | null>(null);
  const [rawFile, setRawFile] = useState<File | null>(null);
  const [validationError, setValidationError] = useState<ValidationFailure | null>(null);
  const [uploadStage, setUploadStage] = useState<'idle' | 'uploading' | 'error' | 'ready'>('idle');
  const [uploadPercent, setUploadPercent] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [active, setActive] = useState<ActiveCodeSession | null>(null);
  const [awaitingApproval, setAwaitingApproval] = useState(false);
  const [approved, setApproved] = useState(false);

  const handleStatusUpdate = useCallback((update: SessionStatusResponse) => {
    if (update.status === 'awaiting_approval') {
      setAwaitingApproval(true);
      setActive((prev) =>
        prev ? { ...prev, claimExpiresAt: update.claim_expires_at ?? prev.claimExpiresAt } : prev,
      );
    }
  }, []);

  const handleTerminal = useCallback(
    (update: SessionStatusResponse) => {
      setActive(null);
      if (update.status === 'expired') {
        navigate('/error?type=expired');
      } else if (update.status === 'cancelled') {
        navigate('/error?type=cancelled');
      } else {
        navigate('/finished?role=sender');
      }
    },
    [navigate],
  );

  useSessionPolling({
    apiBaseUrl: runtime.ok ? runtime.config.apiBaseUrl : null,
    sessionId: active?.id ?? null,
    secret: active?.senderSecret ?? null,
    intervalMs: runtime.ok ? runtime.config.pollIntervalMs : 2000,
    enabled: active !== null,
    onUpdate: handleStatusUpdate,
    onTerminal: handleTerminal,
  });

  function handleSelectFile(file: File | undefined) {
    setErrorMessage(null);
    const result = validateSelectedFile(file);
    if (!result.ok) {
      setValidationError(result);
      setSelectedFile(null);
      setRawFile(null);
      return;
    }
    setValidationError(null);
    setSelectedFile(result.file);
    setRawFile(file ?? null);
  }

  function handleUploadForCode() {
    if (!rawFile || !selectedFile) {
      const empty = validateSelectedFile(undefined);
      if (!empty.ok) setValidationError(empty);
      return;
    }
    if (!runtime.ok) {
      setErrorMessage(runtime.message);
      return;
    }

    void submitGuard.run(async () => {
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      setErrorMessage(null);
      setValidationError(null);
      setUploadStage('uploading');
      setUploadPercent(0);

      try {
        const created = await createCodeSession({ apiBaseUrl: runtime.config.apiBaseUrl });
        const signed = await requestUploadUrl(
          { apiBaseUrl: runtime.config.apiBaseUrl, signal: controller.signal },
          created.id,
          created.sender_secret,
          {
            file_name: selectedFile.name,
            file_size: rawFile.size,
            mime_type: rawFile.type || selectedFile.mimeType,
          },
        );
        await uploadFileDirect(signed.upload_url, rawFile, signed.content_type, {
          expectedSupabaseUrl: runtime.config.supabaseUrl,
          signal: controller.signal,
          onProgress: (pct) => setUploadPercent(pct),
        });
        const completed = await completeUpload(
          { apiBaseUrl: runtime.config.apiBaseUrl, signal: controller.signal },
          created.id,
          created.sender_secret,
        );

        if (!completed.collection_code) {
          throw new ApiError(
            'CODE_NOT_ISSUED',
            'The server did not return a collection code.',
            502,
          );
        }

        setActive({
          id: created.id,
          senderSecret: created.sender_secret,
          matchNumber: created.match_number,
          collectionCode: completed.collection_code,
          expiresAt: completed.expires_at,
          claimExpiresAt: null,
        });
        setUploadStage('ready');
      } catch (err) {
        if (err instanceof ApiError) {
          setErrorMessage(err.message);
        } else {
          setErrorMessage('Upload failed. Check your connection and try again.');
        }
        setUploadStage('error');
      } finally {
        uploadAbortRef.current = null;
      }
    });
  }

  function handleDecision(decision: 'approve' | 'reject') {
    if (!active || !runtime.ok) return;
    void decisionGuard.run(async () => {
      setErrorMessage(null);
      try {
        const res = await decideCodeClaim(
          { apiBaseUrl: runtime.config.apiBaseUrl },
          active.id,
          active.senderSecret,
          decision,
        );
        if (decision === 'reject') {
          setActive(null);
          navigate(
            res.file_deleted === false
              ? '/finished?role=sender&deletion=pending'
              : '/error?type=cancelled',
          );
          return;
        }
        setAwaitingApproval(false);
        setApproved(true);
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.code === 'CLAIM_EXPIRED') {
            setActive(null);
            navigate('/error?type=expired');
            return;
          }
          setErrorMessage(err.message);
        } else {
          setErrorMessage('Could not record your decision. Check your connection and retry.');
        }
      }
    });
  }

  if (active && awaitingApproval) {
    return (
      <AppShell backTo="/">
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <StatusIndicator
              tone="warning"
              icon={<ShieldAlert className="h-4 w-4" strokeWidth={1.75} />}
            >
              Approval needed
            </StatusIndicator>
            {active.claimExpiresAt ? (
              <Countdown
                secondsRemaining={120}
                expiresAtMs={Date.parse(active.claimExpiresAt)}
                live
                onExpire={() => {
                  setActive(null);
                  navigate('/error?type=expired');
                }}
              />
            ) : null}
          </div>

          <Card padding="lg" aria-labelledby="approve-title">
            <div className="flex flex-col gap-6">
              <div>
                <h1 id="approve-title" className="text-2xl font-semibold tracking-tight text-ink">
                  Approve this computer?
                </h1>
                <p className="mt-2 text-base leading-6 text-ink-muted">
                  A computer entered your 6-digit code. Only approve if its screen shows this exact
                  two-digit match number. Rejecting cancels the session and deletes the file.
                </p>
              </div>

              <MatchNumber matchNumber={formatMatchNumber(active.matchNumber)} role="sender" />

              {errorMessage ? (
                <ErrorBox
                  code="APPROVAL_ERROR"
                  title="Could not update claim"
                  message={errorMessage}
                />
              ) : null}

              <div className="flex flex-col gap-3">
                <PrimaryButton
                  fullWidth
                  isLoading={decisionGuard.isSubmitting}
                  onClick={() => handleDecision('approve')}
                  icon={<Check className="h-5 w-5" strokeWidth={1.75} />}
                >
                  Approve download
                </PrimaryButton>
                <SecondaryButton
                  tone="danger"
                  fullWidth
                  disabled={decisionGuard.isSubmitting}
                  onClick={() => handleDecision('reject')}
                  icon={<X className="h-5 w-5" strokeWidth={1.75} />}
                >
                  Reject and delete file
                </SecondaryButton>
              </div>
            </div>
          </Card>
        </div>
      </AppShell>
    );
  }

  if (active) {
    return (
      <AppShell backTo="/">
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <StatusIndicator
              tone="accent"
              icon={<KeyRound className="h-4 w-4" strokeWidth={1.75} />}
            >
              {approved ? 'Computer approved' : 'Waiting for computer'}
            </StatusIndicator>
            <Countdown
              secondsRemaining={600}
              expiresAtMs={Date.parse(active.expiresAt)}
              live
              onExpire={() => {
                setActive(null);
                navigate('/error?type=expired');
              }}
            />
          </div>

          <Card padding="lg" aria-labelledby="code-ready-title">
            <div className="flex flex-col gap-6">
              <div>
                <h1
                  id="code-ready-title"
                  className="text-2xl font-semibold tracking-tight text-ink"
                >
                  {approved ? 'Download unlocked on the computer' : 'Your collection code'}
                </h1>
                <p className="mt-2 text-base leading-6 text-ink-muted">
                  {approved
                    ? 'The approved computer can now download the file. Tap Done there to delete it.'
                    : 'Keep this page open. Enter this 6-digit code on the computer, then approve the request here.'}
                </p>
              </div>

              {!approved ? (
                <div className="rounded-[10px] border border-line-strong bg-canvas px-6 py-5 text-center">
                  <p className="text-sm font-medium text-ink-muted">Collection code</p>
                  <p
                    className="tabular-nums mt-2 font-mono text-4xl font-semibold tracking-[0.2em] text-ink sm:text-5xl"
                    aria-label={`Collection code ${active.collectionCode.split('').join(' ')}`}
                  >
                    {active.collectionCode}
                  </p>
                </div>
              ) : null}

              {selectedFile ? <FileDetails file={selectedFile} /> : null}
            </div>
          </Card>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell backTo="/send" backLabel="Back to QR send">
      <Card padding="lg" aria-labelledby="send-code-title">
        <div className="flex flex-col gap-6">
          <div>
            <StatusIndicator
              tone="neutral"
              icon={<Upload className="h-4 w-4" strokeWidth={1.75} />}
            >
              Upload first
            </StatusIndicator>
            <h1
              id="send-code-title"
              className="mt-4 text-2xl font-semibold tracking-tight text-ink"
            >
              Upload now, collect with a code
            </h1>
            <p className="mt-2 text-base leading-6 text-ink-muted">
              Upload one file up to 25 MB to get a 6-digit code valid for 10 minutes. Keep this page
              open to approve the computer before download.
            </p>
          </div>

          {uploadStage === 'uploading' ? (
            <UploadProgress
              status="uploading"
              percent={uploadPercent}
              onCancel={() => {
                uploadAbortRef.current?.abort();
                setUploadStage('idle');
              }}
            />
          ) : (
            <FilePicker
              selectedFile={selectedFile}
              onSelectFile={handleSelectFile}
              onRemoveFile={() => {
                setSelectedFile(null);
                setRawFile(null);
                setValidationError(null);
              }}
              disabled={submitGuard.isSubmitting}
              hasError={validationError !== null}
            />
          )}

          {validationError ? (
            <ErrorBox
              code={validationError.code}
              title={validationError.title}
              message={validationError.message}
              nextStep={validationError.nextStep}
            />
          ) : null}

          {errorMessage ? (
            <ErrorBox
              code="UPLOAD_FAILED"
              title="Could not create collection code"
              message={errorMessage}
              nextStep="Check your connection and try again."
            />
          ) : null}

          <PrimaryButton
            fullWidth
            isLoading={submitGuard.isSubmitting}
            loadingLabel="Uploading..."
            onClick={handleUploadForCode}
            icon={<KeyRound className="h-5 w-5" strokeWidth={1.75} />}
          >
            Upload and get 6-digit code
          </PrimaryButton>
        </div>
      </Card>
    </AppShell>
  );
}
