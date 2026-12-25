import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, FileUp, Loader2, QrCode, Send, Type, Upload } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { LinkButton } from '../components/common/Button';
import { PrimaryButton } from '../components/common/PrimaryButton';
import { SecondaryButton } from '../components/common/SecondaryButton';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { Alert } from '../components/common/Alert';
import { ErrorBox } from '../components/common/ErrorBox';
import { ConfirmationDialog } from '../components/common/ConfirmationDialog';
import { MatchNumber } from '../components/transfer/MatchNumber';
import { FilePicker } from '../components/transfer/FilePicker';
import { FileDetails } from '../components/transfer/FileDetails';
import { UploadProgress } from '../components/transfer/UploadProgress';
import { Countdown } from '../components/transfer/Countdown';
import { useSubmitGuard } from '../hooks/useSubmitGuard';
import { useSessionPolling } from '../hooks/useSessionPolling';
import { getRuntimeConfig } from '../lib/runtimeConfig';
import {
  clearSenderSession,
  loadSenderSession,
  saveSenderSession,
  type StoredSenderSession,
} from '../lib/sessionStore';
import {
  MAX_TEXT_SNIPPET_LENGTH,
  validateSelectedFile,
  validateTextSnippet,
  type ValidationFailure,
} from '../lib/validation';
import {
  ApiError,
  cancelSession,
  completeUpload,
  joinSession,
  requestUploadUrl,
  submitTextSnippet,
  uploadFileDirect,
  type SessionStatusResponse,
  type TextKind,
} from '../services/sessionsApi';
import { formatMatchNumber, parseAndStripJoinLink } from '../utils/qrLink';
import type { ComposeMode, PreviewFile } from '../types/transfer';

type UploadStage = 'idle' | 'uploading' | 'verifying' | 'error' | 'done';

export function SendComposePage() {
  const navigate = useNavigate();
  const runtime = useMemo(() => getRuntimeConfig(), []);
  const textInputId = useId();
  const errorBoxId = useId();
  const matchCheckboxId = useId();
  const didInitRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const submitGuard = useSubmitGuard();
  const cancelGuard = useSubmitGuard();

  const [session, setSession] = useState<StoredSenderSession | null>(null);
  const [isJoining, setIsJoining] = useState(false);
  const [joinError, setJoinError] = useState<{
    code: string;
    message: string;
    nextStep: string;
  } | null>(null);
  const [mode, setMode] = useState<ComposeMode>('file');
  const [textKind, setTextKind] = useState<TextKind>('plain');
  const [selectedFile, setSelectedFile] = useState<PreviewFile | null>(null);
  const [rawFile, setRawFile] = useState<File | null>(null);
  const [snippet, setSnippet] = useState<string>('');
  const [textSent, setTextSent] = useState(false);
  const [validationError, setValidationError] = useState<ValidationFailure | null>(null);
  const [uploadStage, setUploadStage] = useState<UploadStage>('idle');
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [backendNotice, setBackendNotice] = useState<string | null>(null);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [confirmMismatchOpen, setConfirmMismatchOpen] = useState(false);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (didInitRef.current) {
      return;
    }
    didInitRef.current = true;

    const parsed = parseAndStripJoinLink(window.location);

    if (parsed.kind === 'invalid') {
      clearSenderSession();
      setJoinError({
        code: 'INVALID_QR_LINK',
        message:
          parsed.reason === 'token_in_query'
            ? 'This link placed the join token in the URL query string instead of the fragment and was rejected for safety.'
            : 'This QR link is incomplete or corrupted.',
        nextStep: 'Scan a fresh QR code directly from the computer screen.',
      });
      return;
    }

    if (parsed.kind === 'none') {
      const existing = loadSenderSession();
      if (existing) {
        setSession(existing);
      }
      return;
    }

    if (!runtime.ok) {
      setJoinError({
        code: 'CONFIG_ERROR',
        message: runtime.message,
        nextStep: 'Check client environment configuration and reload.',
      });
      return;
    }

    const { sessionId, joinToken } = parsed;
    setIsJoining(true);
    setJoinError(null);
    clearSenderSession();

    void joinSession({ apiBaseUrl: runtime.config.apiBaseUrl }, sessionId, joinToken)
      .then((joined) => {
        const stored: StoredSenderSession = {
          id: joined.id,
          senderSecret: joined.sender_secret,
          matchNumber: joined.match_number,
          expiresAt: joined.expires_at,
          matchVerified: false,
        };
        saveSenderSession(stored);
        setSession(stored);
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError) {
          if (error.code === 'SESSION_ALREADY_JOINED') {
            navigate('/error?type=occupied');
            return;
          }
          if (error.code === 'SESSION_EXPIRED') {
            navigate('/error?type=expired');
            return;
          }
          if (error.code === 'SESSION_CANCELLED') {
            navigate('/error?type=cancelled');
            return;
          }
          setJoinError({
            code: error.code,
            message: error.message,
            nextStep: 'Create a new QR code on the computer and scan it again.',
          });
          return;
        }
        setJoinError({
          code: 'NETWORK_ERROR',
          message: 'Could not connect to the session.',
          nextStep: 'Check your mobile data or Wi-Fi and scan the QR code again.',
        });
      })
      .finally(() => {
        setIsJoining(false);
      });
  }, [navigate, runtime]);

  const handleTerminal = useCallback(
    (update: SessionStatusResponse) => {
      uploadAbortRef.current?.abort();
      clearSenderSession();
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

  const handleUnauthorized = useCallback(() => {
    uploadAbortRef.current?.abort();
    clearSenderSession();
    setSession(null);
    setJoinError({
      code: 'SESSION_UNAVAILABLE',
      message: 'This session is no longer active on the server.',
      nextStep: 'Scan a fresh QR code from the computer screen.',
    });
  }, []);

  const polling = useSessionPolling({
    apiBaseUrl: runtime.ok ? runtime.config.apiBaseUrl : null,
    sessionId: session?.id ?? null,
    secret: session?.senderSecret ?? null,
    intervalMs: runtime.ok ? runtime.config.pollIntervalMs : 2000,
    enabled: session !== null && !confirmCancelOpen && !confirmMismatchOpen,
    onTerminal: handleTerminal,
    onUnauthorized: handleUnauthorized,
  });

  function handleMatchVerifiedChange(checked: boolean) {
    if (!session) return;
    const updated: StoredSenderSession = { ...session, matchVerified: checked };
    saveSenderSession(updated);
    setSession(updated);
    if (checked && validationError?.code === 'EMPTY_SELECTION') {
      setValidationError(null);
    }
  }

  function handleModeChange(nextMode: ComposeMode) {
    setMode(nextMode);
    setValidationError(null);
    setBackendNotice(null);
    setUploadError(null);
  }

  function handleFileSelected(file: File | undefined) {
    setBackendNotice(null);
    setUploadError(null);
    setUploadStage('idle');
    setUploadPercent(0);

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

  function handleRemoveFile() {
    setSelectedFile(null);
    setRawFile(null);
    setValidationError(null);
    setBackendNotice(null);
    setUploadError(null);
    setUploadStage('idle');
    setUploadPercent(0);
  }

  async function performFileUpload() {
    if (!session || !rawFile || !selectedFile || !runtime.ok) {
      return;
    }

    uploadAbortRef.current?.abort();
    const controller = new AbortController();
    uploadAbortRef.current = controller;

    setValidationError(null);
    setBackendNotice(null);
    setUploadError(null);
    setUploadPercent(0);
    setUploadStage('uploading');

    try {
      const signed = await requestUploadUrl(
        { apiBaseUrl: runtime.config.apiBaseUrl, signal: controller.signal },
        session.id,
        session.senderSecret,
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

      setUploadStage('verifying');
      await completeUpload(
        { apiBaseUrl: runtime.config.apiBaseUrl, signal: controller.signal },
        session.id,
        session.senderSecret,
      );

      setUploadStage('done');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        setUploadStage('idle');
        return;
      }

      if (error instanceof ApiError) {
        if (error.code === 'SESSION_EXPIRED') {
          clearSenderSession();
          navigate('/error?type=expired');
          return;
        }
        if (error.code === 'SESSION_CANCELLED') {
          clearSenderSession();
          navigate('/error?type=cancelled');
          return;
        }
        setUploadError(error.message);
      } else {
        setUploadError('The upload could not finish. Check your connection and retry.');
      }
      setUploadStage('error');
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
    }
  }

  function handleSubmit() {
    void submitGuard.run(async () => {
      setBackendNotice(null);

      if (!session?.matchVerified) {
        setValidationError({
          ok: false,
          code: 'EMPTY_SELECTION',
          title: 'Verify the match number first',
          message:
            'Confirm that the two-digit match number on your phone matches the computer screen before sending.',
          nextStep: 'Check the checkbox above, or cancel if the numbers do not match.',
        });
        return;
      }

      if (mode === 'file') {
        if (!selectedFile || !rawFile) {
          const emptyResult = validateSelectedFile(undefined);
          if (!emptyResult.ok) {
            setValidationError(emptyResult);
          }
          return;
        }
        await performFileUpload();
        return;
      }

      const textResult = validateTextSnippet(snippet, textKind);
      if (!textResult.ok) {
        setValidationError(textResult);
        return;
      }
      if (!session || !runtime.ok) {
        setBackendNotice('Backend API configuration is missing. Could not send text.');
        return;
      }
      setValidationError(null);
      try {
        await submitTextSnippet(
          { apiBaseUrl: runtime.config.apiBaseUrl },
          session.id,
          session.senderSecret,
          textKind,
          textResult.text,
        );
        setTextSent(true);
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.code === 'SESSION_EXPIRED') {
            clearSenderSession();
            navigate('/error?type=expired');
            return;
          }
          if (error.code === 'SESSION_CANCELLED') {
            clearSenderSession();
            navigate('/error?type=cancelled');
            return;
          }
          setBackendNotice(error.message);
        } else {
          setBackendNotice('Could not send text. Check your connection and try again.');
        }
      }
    });
  }

  function handleConfirmCancel() {
    void cancelGuard.run(async () => {
      uploadAbortRef.current?.abort();
      setConfirmCancelOpen(false);
      setConfirmMismatchOpen(false);
      if (session && runtime.ok) {
        try {
          await cancelSession(
            { apiBaseUrl: runtime.config.apiBaseUrl },
            session.id,
            session.senderSecret,
          );
        } catch {
          // Always clear local session state even if network dropped during cancellation.
        }
      }
      clearSenderSession();
      setSession(null);
      setSelectedFile(null);
      setRawFile(null);
      setSnippet('');
      navigate('/error?type=cancelled');
    });
  }

  function handleExpire() {
    uploadAbortRef.current?.abort();
    clearSenderSession();
    navigate('/error?type=expired');
  }

  if (isJoining) {
    return (
      <AppShell backTo="/" showHost>
        <Card padding="lg" role="status" aria-live="polite">
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <Loader2
              className="h-7 w-7 animate-spin text-accent motion-reduce:animate-none"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <h1 className="text-xl font-semibold text-ink">Connecting to the computer...</h1>
            <p className="text-base text-ink-muted">
              Exchanging the one-time QR token for a session secret.
            </p>
          </div>
        </Card>
      </AppShell>
    );
  }

  if (joinError) {
    return (
      <AppShell backTo="/" showHost>
        <Card padding="lg">
          <div className="flex flex-col gap-5">
            <ErrorBox
              code={joinError.code}
              title="Could not join session"
              message={joinError.message}
              nextStep={joinError.nextStep}
            />
            <LinkButton to="/" variant="primary" size="lg" fullWidth>
              Back to home
            </LinkButton>
          </div>
        </Card>
      </AppShell>
    );
  }

  if (!session) {
    return (
      <AppShell backTo="/" showHost>
        <Card padding="lg">
          <div className="flex flex-col items-center gap-4 py-6 text-center">
            <QrCode className="h-8 w-8 text-accent" strokeWidth={1.75} aria-hidden="true" />
            <h1 className="text-2xl font-semibold tracking-tight text-ink">
              Scan the QR code on the computer
            </h1>
            <p className="max-w-sm text-base leading-6 text-ink-muted">
              Open Receive on the shared computer, then point your phone camera at the QR code to
              pair this device.
            </p>
            <div className="flex w-full flex-col gap-3 pt-2 sm:flex-row">
              <LinkButton to="/receive" variant="primary" size="lg" fullWidth>
                Receive on this device
              </LinkButton>
              <LinkButton to="/" variant="secondary" size="lg" fullWidth>
                Back to home
              </LinkButton>
            </div>
          </div>
        </Card>
      </AppShell>
    );
  }

  const formattedMatch = formatMatchNumber(session.matchNumber);

  if ((uploadStage === 'done' && selectedFile) || textSent) {
    return (
      <AppShell backTo="/" showHost>
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <StatusIndicator tone="accent" icon={<FileUp className="h-4 w-4" strokeWidth={1.75} />}>
              {textSent ? 'Text sent' : 'File sent'}
            </StatusIndicator>
            <Countdown
              secondsRemaining={600}
              expiresAtMs={Date.parse(session.expiresAt)}
              live
              onExpire={handleExpire}
            />
          </div>
          <Card padding="lg">
            <div className="flex flex-col gap-5">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight text-ink">
                  {textSent ? 'Text is ready on the computer' : 'File is ready on the computer'}
                </h1>
                <p className="mt-2 text-base leading-6 text-ink-muted">
                  {textSent
                    ? 'Copy or open it on the computer, then tap Done there to delete it from the database.'
                    : 'Download it on the computer, then tap Done there to delete it from the server.'}
                </p>
              </div>
              {selectedFile && !textSent ? <FileDetails file={selectedFile} /> : null}
              <LinkButton to="/" variant="secondary" size="lg" fullWidth>
                Done on this phone
              </LinkButton>
            </div>
          </Card>
        </div>
      </AppShell>
    );
  }

  const isUploadingOrVerifying = uploadStage === 'uploading' || uploadStage === 'verifying';

  return (
    <AppShell backTo="/" showHost>
      <div className="flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <StatusIndicator tone="accent" icon={<FileUp className="h-4 w-4" strokeWidth={1.75} />}>
            {uploadStage === 'verifying'
              ? 'Verifying file'
              : uploadStage === 'uploading'
                ? 'Uploading file'
                : 'Connected to computer'}
          </StatusIndicator>
          <Countdown
            secondsRemaining={600}
            expiresAtMs={Date.parse(session.expiresAt)}
            live
            onExpire={handleExpire}
          />
        </div>

        {polling.transientError ? (
          <Alert tone="warning" title="Connection hiccup">
            {polling.transientError} Retrying automatically.
          </Alert>
        ) : null}

        <Card padding="lg" aria-labelledby="compose-title">
          <div className="flex flex-col gap-6">
            <div>
              <h1 id="compose-title" className="text-2xl font-semibold tracking-tight text-ink">
                {uploadStage === 'verifying'
                  ? 'Checking your file'
                  : uploadStage === 'uploading'
                    ? 'Sending your file'
                    : 'Send to the computer'}
              </h1>
              <p className="mt-2 text-base leading-6 text-ink-muted">
                {isUploadingOrVerifying
                  ? 'Keep this screen open until the server finishes verifying your file.'
                  : 'Choose one file up to 25 MB, or switch to text to send a link or code snippet.'}
              </p>
            </div>

            {isUploadingOrVerifying || uploadStage === 'error' ? (
              <div className="flex flex-col gap-4">
                {selectedFile ? <FileDetails file={selectedFile} /> : null}
                <UploadProgress
                  status={uploadStage === 'error' ? 'error' : 'uploading'}
                  percent={uploadStage === 'verifying' ? 100 : uploadPercent}
                  errorMessage={uploadError ?? undefined}
                  isBusy={submitGuard.isSubmitting}
                  onRetry={() => void submitGuard.run(() => performFileUpload())}
                  onCancel={() => setConfirmCancelOpen(true)}
                />
                {uploadStage === 'error' ? (
                  <SecondaryButton
                    tone="ghost"
                    fullWidth
                    disabled={submitGuard.isSubmitting}
                    onClick={handleRemoveFile}
                  >
                    Choose a different file
                  </SecondaryButton>
                ) : null}
              </div>
            ) : (
              <>
                <div
                  role="tablist"
                  aria-label="Content type"
                  className="grid grid-cols-2 gap-2 rounded-[10px] border border-line bg-canvas p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mode === 'file'}
                    onClick={() => handleModeChange('file')}
                    className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-[8px] px-4 text-base font-medium transition-colors cursor-pointer ${
                      mode === 'file'
                        ? 'border border-line bg-surface text-ink'
                        : 'border border-transparent text-ink-muted hover:text-ink'
                    }`}
                  >
                    <Upload className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                    <span>File</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={mode === 'text'}
                    onClick={() => handleModeChange('text')}
                    className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-[8px] px-4 text-base font-medium transition-colors cursor-pointer ${
                      mode === 'text'
                        ? 'border border-line bg-surface text-ink'
                        : 'border border-transparent text-ink-muted hover:text-ink'
                    }`}
                  >
                    <Type className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                    <span>Text or code</span>
                  </button>
                </div>

                {mode === 'file' ? (
                  <FilePicker
                    selectedFile={selectedFile}
                    onSelectFile={handleFileSelected}
                    onRemoveFile={handleRemoveFile}
                    disabled={submitGuard.isSubmitting}
                    errorId={validationError ? errorBoxId : undefined}
                    hasError={validationError !== null}
                  />
                ) : (
                  <div className="flex flex-col gap-3">
                    <div
                      role="radiogroup"
                      aria-label="Text content type"
                      className="grid grid-cols-3 gap-2"
                    >
                      {(
                        [
                          { id: 'plain', label: 'Plain text' },
                          { id: 'link', label: 'Link' },
                          { id: 'code', label: 'Code snippet' },
                        ] as const
                      ).map((option) => (
                        <button
                          key={option.id}
                          type="button"
                          role="radio"
                          aria-checked={textKind === option.id}
                          onClick={() => {
                            setTextKind(option.id);
                            if (validationError) setValidationError(null);
                            if (backendNotice) setBackendNotice(null);
                          }}
                          className={`min-h-10 rounded-[10px] border px-3 text-sm font-medium transition-colors cursor-pointer ${
                            textKind === option.id
                              ? 'border-accent bg-accent-soft text-accent'
                              : 'border-line bg-canvas text-ink-muted hover:border-line-strong hover:text-ink'
                          }`}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-baseline justify-between gap-2">
                      <label htmlFor={textInputId} className="text-base font-medium text-ink">
                        {textKind === 'link'
                          ? 'HTTP or HTTPS link'
                          : textKind === 'code'
                            ? 'C / C++ code snippet'
                            : 'Plain text'}
                      </label>
                      <span className="tabular-nums text-sm text-ink-muted">
                        {Array.from(snippet).length.toLocaleString()} /{' '}
                        {MAX_TEXT_SNIPPET_LENGTH.toLocaleString()}
                      </span>
                    </div>

                    {textKind === 'link' ? (
                      <input
                        id={textInputId}
                        type="url"
                        value={snippet}
                        disabled={submitGuard.isSubmitting}
                        onChange={(event) => {
                          setSnippet(event.target.value);
                          if (validationError) setValidationError(null);
                          if (backendNotice) setBackendNotice(null);
                        }}
                        aria-invalid={validationError ? true : undefined}
                        aria-describedby={validationError ? errorBoxId : undefined}
                        placeholder="https://example.com/resource"
                        className="min-h-12 w-full rounded-[10px] border border-line bg-canvas px-4 text-base text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none disabled:opacity-60"
                      />
                    ) : (
                      <textarea
                        id={textInputId}
                        rows={textKind === 'code' ? 8 : 6}
                        value={snippet}
                        disabled={submitGuard.isSubmitting}
                        spellCheck={textKind !== 'code'}
                        autoCapitalize={textKind === 'code' ? 'off' : undefined}
                        autoCorrect={textKind === 'code' ? 'off' : undefined}
                        onChange={(event) => {
                          setSnippet(event.target.value);
                          if (validationError) setValidationError(null);
                          if (backendNotice) setBackendNotice(null);
                        }}
                        aria-invalid={validationError ? true : undefined}
                        aria-describedby={validationError ? errorBoxId : undefined}
                        placeholder={
                          textKind === 'code'
                            ? '#include <iostream>\nint main() {\n    return 0;\n}'
                            : 'Paste or type plain text'
                        }
                        className={`w-full rounded-[10px] border border-line bg-canvas p-4 leading-6 text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none disabled:opacity-60 ${
                          textKind === 'code' ? 'font-mono text-sm whitespace-pre' : 'text-base'
                        }`}
                      />
                    )}
                    <p className="text-sm leading-5 text-ink-muted">
                      {textKind === 'link'
                        ? 'Only http:// and https:// links are allowed. Links never open automatically.'
                        : textKind === 'code'
                          ? 'Whitespace, indentation, and symbols are preserved verbatim.'
                          : 'Rendered as plain text. Do not paste passwords or private keys.'}
                    </p>
                  </div>
                )}

                <div className="flex flex-col gap-3">
                  <MatchNumber matchNumber={formattedMatch} role="sender" />

                  <label
                    htmlFor={matchCheckboxId}
                    className="flex cursor-pointer items-start gap-3 rounded-[10px] border border-line bg-canvas p-4"
                  >
                    <input
                      id={matchCheckboxId}
                      type="checkbox"
                      checked={session.matchVerified}
                      onChange={(event) => handleMatchVerifiedChange(event.target.checked)}
                      className="mt-1 h-5 w-5 shrink-0 accent-[#0F6B4F]"
                    />
                    <span className="text-base leading-6 text-ink">
                      I checked the computer screen and it also shows{' '}
                      <strong className="tabular-nums font-semibold">{formattedMatch}</strong>.
                    </span>
                  </label>

                  <SecondaryButton
                    tone="ghost"
                    size="md"
                    onClick={() => setConfirmMismatchOpen(true)}
                    icon={<AlertTriangle className="h-4 w-4 text-warning" strokeWidth={1.75} />}
                  >
                    The numbers do not match
                  </SecondaryButton>
                </div>

                {validationError ? (
                  <ErrorBox
                    id={errorBoxId}
                    code={validationError.code}
                    title={validationError.title}
                    message={validationError.message}
                    nextStep={validationError.nextStep}
                  />
                ) : null}

                {backendNotice ? (
                  <ErrorBox
                    code="TEXT_API_PENDING"
                    title="Text transfer is next"
                    message={backendNotice}
                    nextStep="Use File mode to transfer a document, image, or source file now."
                  />
                ) : null}

                <div className="flex flex-col gap-3">
                  <PrimaryButton
                    fullWidth
                    disabled={!session.matchVerified}
                    isLoading={submitGuard.isSubmitting}
                    loadingLabel={mode === 'file' ? 'Uploading...' : 'Checking text...'}
                    onClick={handleSubmit}
                    icon={<Send className="h-5 w-5" strokeWidth={1.75} />}
                  >
                    {mode === 'file' ? 'Send file' : 'Send text'}
                  </PrimaryButton>
                  <SecondaryButton
                    tone="ghost"
                    fullWidth
                    disabled={submitGuard.isSubmitting}
                    onClick={() => setConfirmCancelOpen(true)}
                  >
                    Cancel
                  </SecondaryButton>
                </div>
              </>
            )}
          </div>
        </Card>
      </div>

      <ConfirmationDialog
        open={confirmCancelOpen}
        title="Cancel this transfer?"
        description="Your selected file or upload will be discarded and this session will close."
        confirmLabel="Cancel transfer"
        cancelLabel="Keep going"
        destructive
        isConfirming={cancelGuard.isSubmitting}
        onConfirm={handleConfirmCancel}
        onCancel={() => setConfirmCancelOpen(false)}
      />

      <ConfirmationDialog
        open={confirmMismatchOpen}
        title="Numbers do not match?"
        description="If the computer shows a different number, you may have scanned someone else's QR code. Cancel this session and check the computer screen."
        confirmLabel="Cancel and disconnect"
        cancelLabel="Check again"
        destructive
        isConfirming={cancelGuard.isSubmitting}
        onConfirm={handleConfirmCancel}
        onCancel={() => setConfirmMismatchOpen(false)}
      />
    </AppShell>
  );
}
