import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircle2, Download, Loader2, Trash2 } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { LinkButton } from '../components/common/Button';
import { PrimaryButton } from '../components/common/PrimaryButton';
import { SecondaryButton } from '../components/common/SecondaryButton';
import { StatusIndicator } from '../components/common/StatusIndicator';
import { ErrorBox } from '../components/common/ErrorBox';
import { ConfirmationDialog } from '../components/common/ConfirmationDialog';
import { Countdown } from '../components/transfer/Countdown';
import { FileDetails } from '../components/transfer/FileDetails';
import { SafetyNotice } from '../components/transfer/SafetyNotice';
import { TextDisplay } from '../components/transfer/TextDisplay';
import { useSubmitGuard } from '../hooks/useSubmitGuard';
import { getRuntimeConfig } from '../lib/runtimeConfig';
import { clearReceiverSession, loadReceiverSession } from '../lib/sessionStore';
import {
  ApiError,
  cancelSession,
  getSessionStatus,
  requestDownloadUrl,
  validateSignedStorageUrl,
  type TextKind,
} from '../services/sessionsApi';
import { getFileExtension } from '../utils/format';
import { PREVIEW_FILE, PREVIEW_REMAINING_SECONDS } from '../data/mockStates';
import type { PreviewFile } from '../types/transfer';

export function ReceiveReceivedPage() {
  const navigate = useNavigate();
  const runtime = useMemo(() => getRuntimeConfig(), []);
  const storedSession = useMemo(() => loadReceiverSession(), []);
  const isLive = storedSession !== null && runtime.ok;

  const [liveFile, setLiveFile] = useState<PreviewFile | null>(null);
  const [liveText, setLiveText] = useState<{ body: string; kind: TextKind } | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(storedSession?.expiresAt ?? null);
  const [isLoadingFile, setIsLoadingFile] = useState<boolean>(isLive);
  const [downloadError, setDownloadError] = useState<{ code: string; message: string } | null>(
    null,
  );
  const [confirmDoneOpen, setConfirmDoneOpen] = useState(false);
  const downloadGuard = useSubmitGuard();
  const doneGuard = useSubmitGuard();

  useEffect(() => {
    if (!storedSession || !runtime.ok) {
      setIsLoadingFile(false);
      return;
    }

    let active = true;
    const controller = new AbortController();
    void getSessionStatus(
      { apiBaseUrl: runtime.config.apiBaseUrl, signal: controller.signal },
      storedSession.id,
      storedSession.receiverSecret,
    )
      .then((status) => {
        if (!active) return;
        setExpiresAt(status.expires_at);
        if (status.status === 'expired') {
          clearReceiverSession();
          navigate('/error?type=expired');
          return;
        }
        if (status.status === 'cancelled') {
          clearReceiverSession();
          navigate('/error?type=cancelled');
          return;
        }
        if (status.status === 'done') {
          clearReceiverSession();
          navigate('/finished?role=receiver');
          return;
        }
        if (status.file) {
          setLiveFile({
            name: status.file.name,
            sizeBytes: status.file.size,
            mimeType: status.file.mime_type,
            extension: getFileExtension(status.file.name),
          });
          setLiveText(null);
        } else if (status.role === 'receiver' && status.text_body) {
          setLiveText({
            body: status.text_body,
            kind: status.text_kind ?? 'plain',
          });
          setLiveFile(null);
        }
      })
      .catch((error: unknown) => {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return;
        if (error instanceof ApiError) {
          setDownloadError({ code: error.code, message: error.message });
        } else {
          setDownloadError({
            code: 'NETWORK_ERROR',
            message: 'Could not load received file details.',
          });
        }
      })
      .finally(() => {
        if (active) setIsLoadingFile(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [navigate, runtime, storedSession]);

  function handleDownloadClick() {
    void downloadGuard.run(async () => {
      if (!isLive || !storedSession || !runtime.ok) {
        setDownloadError({
          code: 'BACKEND_NOT_CONNECTED',
          message:
            'No live session is active. Pair a phone on /receive to download real files via 60-second signed links.',
        });
        return;
      }

      setDownloadError(null);
      try {
        const result = await requestDownloadUrl(
          { apiBaseUrl: runtime.config.apiBaseUrl },
          storedSession.id,
          storedSession.receiverSecret,
        );
        if (!validateSignedStorageUrl(result.download_url, runtime.config.supabaseUrl)) {
          setDownloadError({
            code: 'UNTRUSTED_DOWNLOAD_URL',
            message: 'The download link did not match the configured storage server.',
          });
          return;
        }
        const anchor = document.createElement('a');
        anchor.href = result.download_url;
        anchor.download = result.file_name;
        anchor.rel = 'noopener noreferrer';
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.code === 'SESSION_EXPIRED') {
            clearReceiverSession();
            navigate('/error?type=expired');
            return;
          }
          setDownloadError({ code: error.code, message: error.message });
        } else {
          setDownloadError({
            code: 'DOWNLOAD_FAILED',
            message: 'Could not start the download. Try again.',
          });
        }
      }
    });
  }

  function handleConfirmDone() {
    void doneGuard.run(async () => {
      setConfirmDoneOpen(false);
      if (isLive && storedSession && runtime.ok) {
        try {
          const result = await cancelSession(
            { apiBaseUrl: runtime.config.apiBaseUrl },
            storedSession.id,
            storedSession.receiverSecret,
          );
          clearReceiverSession();
          const deletionQuery = result.file_deleted ? 'confirmed' : 'pending';
          navigate(`/finished?role=receiver&deletion=${deletionQuery}`);
          return;
        } catch {
          // Do NOT clear or claim confirmed deletion when network outcome is uncertain.
          navigate('/finished?role=receiver&deletion=uncertain');
          return;
        }
      }
      navigate('/finished?role=receiver');
    });
  }

  const displayedFile = isLive ? liveFile : PREVIEW_FILE;

  return (
    <AppShell backTo="/" showHost>
      <div className="flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <StatusIndicator
            tone="accent"
            icon={<CheckCircle2 className="h-4 w-4" strokeWidth={1.75} />}
          >
            {isLive ? 'File received' : 'File received (preview)'}
          </StatusIndicator>
          {expiresAt ? (
            <Countdown
              secondsRemaining={PREVIEW_REMAINING_SECONDS}
              expiresAtMs={Date.parse(expiresAt)}
              live
              onExpire={() => {
                clearReceiverSession();
                navigate('/error?type=expired');
              }}
            />
          ) : (
            <Countdown secondsRemaining={PREVIEW_REMAINING_SECONDS} />
          )}
        </div>

        <Card padding="lg" aria-labelledby="received-title">
          <div className="flex flex-col gap-6">
            <div>
              <h1 id="received-title" className="text-2xl font-semibold tracking-tight text-ink">
                {liveText ? 'Text received' : 'Ready to download'}
              </h1>
              <p className="mt-2 text-base leading-6 text-ink-muted">
                {liveText
                  ? 'Copy what you need, then tap Done to delete it from the database.'
                  : 'Save the file to this computer, then tap Done to delete the copy from the server.'}
              </p>
            </div>

            {isLoadingFile ? (
              <div className="flex items-center gap-3 rounded-[10px] border border-line bg-canvas p-4">
                <Loader2
                  className="h-5 w-5 animate-spin text-accent motion-reduce:animate-none"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span className="text-base text-ink-muted">Loading received content...</span>
              </div>
            ) : liveText ? (
              <TextDisplay textBody={liveText.body} textKind={liveText.kind} />
            ) : displayedFile ? (
              <FileDetails file={displayedFile} />
            ) : (
              <ErrorBox
                code="FILE_NOT_READY"
                title="No content is available"
                message="The sender has not completed a transfer for this session."
                nextStep="Return to the QR screen or start a new receive session."
              />
            )}

            <SafetyNotice variant="open-warning" />

            {downloadError ? (
              <ErrorBox
                code={downloadError.code}
                title="Download could not start"
                message={downloadError.message}
                nextStep="Request a fresh download link while the session is still open."
              />
            ) : null}

            <div className="flex flex-col gap-3 sm:flex-row">
              {liveText ? null : displayedFile ? (
                <PrimaryButton
                  fullWidth
                  isLoading={downloadGuard.isSubmitting}
                  loadingLabel="Preparing link..."
                  onClick={handleDownloadClick}
                  icon={<Download className="h-5 w-5" strokeWidth={1.75} />}
                >
                  Download file
                </PrimaryButton>
              ) : (
                <LinkButton to="/receive" variant="primary" size="lg" fullWidth>
                  Back to receive
                </LinkButton>
              )}
              <SecondaryButton
                fullWidth
                disabled={doneGuard.isSubmitting}
                onClick={() => setConfirmDoneOpen(true)}
                icon={<Trash2 className="h-5 w-5" strokeWidth={1.75} />}
              >
                Done and delete
              </SecondaryButton>
            </div>

            <p className="text-sm leading-5 text-ink-muted">
              Download links expire after 60 seconds and force file download as an attachment.
            </p>
          </div>
        </Card>
      </div>

      <ConfirmationDialog
        open={confirmDoneOpen}
        title="Close session and delete file?"
        description="Tap Done only after you have saved the file you need. Closing this session deletes the copy on the server."
        confirmLabel="Done and delete"
        cancelLabel="Go back"
        isConfirming={doneGuard.isSubmitting}
        onConfirm={handleConfirmDone}
        onCancel={() => setConfirmDoneOpen(false)}
      />
    </AppShell>
  );
}
