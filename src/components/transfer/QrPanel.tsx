import { Loader2, QrCode as QrIcon } from 'lucide-react';
import { QrCode } from './QrCode';
import { QrPlaceholder } from './QrPlaceholder';

export interface QrPanelProps {
  status?: 'ready' | 'loading' | 'empty';
  /** Live join URL (`https://.../send?s=<id>#<token>`) to render as a scannable QR code. */
  qrValue?: string | null;
  caption?: string;
  className?: string;
}

export function QrPanel({ status = 'ready', qrValue, caption, className = '' }: QrPanelProps) {
  if (status === 'loading') {
    return (
      <div
        role="status"
        aria-live="polite"
        className={`flex aspect-square w-full max-w-[280px] flex-col items-center justify-center gap-3 rounded-[10px] border border-line bg-canvas p-6 text-center sm:max-w-[304px] ${className}`}
      >
        <Loader2
          className="h-7 w-7 animate-spin text-accent motion-reduce:animate-none"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <p className="text-base font-medium text-ink">Creating session...</p>
      </div>
    );
  }

  if (status === 'empty') {
    return (
      <div
        className={`flex aspect-square w-full max-w-[280px] flex-col items-center justify-center gap-3 rounded-[10px] border border-dashed border-line-strong bg-canvas p-6 text-center sm:max-w-[304px] ${className}`}
      >
        <QrIcon className="h-8 w-8 text-ink-muted" strokeWidth={1.75} aria-hidden="true" />
        <p className="text-base font-medium text-ink">No active QR code</p>
        <p className="text-sm text-ink-muted">
          {caption ?? 'Start a new session to display a scannable code.'}
        </p>
      </div>
    );
  }

  if (qrValue) {
    return <QrCode value={qrValue} className={className} />;
  }

  return <QrPlaceholder className={className} />;
}
