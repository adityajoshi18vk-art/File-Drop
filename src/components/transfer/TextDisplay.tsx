import { useState } from 'react';
import { Check, Copy, ExternalLink, AlertTriangle } from 'lucide-react';
import { isSafeHttpUrl, parseSafeTextSegments } from '../../utils/safeLinks';
import { SecondaryButton } from '../common/SecondaryButton';
import { StatusBadge } from '../common/StatusBadge';
import type { TextKind } from '../../services/sessionsApi';

export interface TextDisplayProps {
  readonly textBody: string;
  readonly textKind: TextKind;
  readonly className?: string;
}

const KIND_LABELS: Record<TextKind, string> = {
  plain: 'Plain text',
  link: 'Link',
  code: 'Code snippet',
};

export function TextDisplay({ textBody, textKind, className = '' }: TextDisplayProps) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');

  async function handleCopy() {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(textBody);
      setCopyState('copied');
      window.setTimeout(() => setCopyState('idle'), 2000);
    } catch {
      setCopyState('error');
    }
  }

  const trimmedLink = textBody.trim();
  const isValidLink = textKind === 'link' && isSafeHttpUrl(trimmedLink);
  const plainSegments = textKind === 'plain' ? parseSafeTextSegments(textBody) : [];

  return (
    <div className={`rounded-[10px] border border-line bg-canvas p-4 ${className}`}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <StatusBadge tone="neutral" icon={<span className="sr-only">{KIND_LABELS[textKind]}</span>}>
          {KIND_LABELS[textKind]}
        </StatusBadge>

        <SecondaryButton
          size="md"
          onClick={() => void handleCopy()}
          icon={
            copyState === 'copied' ? (
              <Check className="h-4 w-4 text-accent" strokeWidth={1.75} />
            ) : (
              <Copy className="h-4 w-4" strokeWidth={1.75} />
            )
          }
        >
          {copyState === 'copied' ? 'Copied' : 'Copy'}
        </SecondaryButton>
      </div>

      {copyState === 'error' ? (
        <p role="alert" className="mb-3 text-sm text-error">
          Could not copy automatically. Select the text below and press Ctrl+C.
        </p>
      ) : null}

      {textKind === 'code' ? (
        <pre
          data-testid="code-display"
          className="max-h-[420px] overflow-auto rounded-[8px] border border-line bg-surface p-4 font-mono text-sm leading-6 text-ink whitespace-pre"
        >
          <code>{textBody}</code>
        </pre>
      ) : textKind === 'link' ? (
        isValidLink ? (
          <div className="rounded-[8px] border border-line bg-surface p-4">
            <a
              href={trimmedLink}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="inline-flex items-start gap-2 font-medium text-accent underline underline-offset-4 [overflow-wrap:anywhere]"
            >
              <span>{trimmedLink}</span>
              <ExternalLink
                className="mt-1 h-4 w-4 shrink-0"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            </a>
          </div>
        ) : (
          <div className="rounded-[8px] border border-warning-border bg-warning-soft p-4">
            <p className="flex items-center gap-2 text-sm font-medium text-warning">
              <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span>Link disabled because its scheme is not HTTP or HTTPS.</span>
            </p>
            <p className="mt-2 font-mono text-sm text-ink [overflow-wrap:anywhere]">{textBody}</p>
          </div>
        )
      ) : (
        <div
          data-testid="plain-text-display"
          className="max-h-[420px] overflow-auto rounded-[8px] border border-line bg-surface p-4 text-base leading-6 text-ink whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {plainSegments.map((segment, idx) =>
            segment.kind === 'link' ? (
              <a
                key={`${idx}-${segment.href}`}
                href={segment.href}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="font-medium text-accent underline underline-offset-4"
              >
                {segment.label}
              </a>
            ) : (
              <span key={idx}>{segment.value}</span>
            ),
          )}
        </div>
      )}
    </div>
  );
}
