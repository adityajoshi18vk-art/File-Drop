import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { AlertCircle } from 'lucide-react';

export interface QrCodeProps {
  /** Exact URL to encode (must carry any join token strictly after `#`). */
  readonly value: string;
  readonly alt?: string;
  readonly className?: string;
}

/**
 * Generates a high-contrast QR code PNG data URL strictly in the browser.
 * Using `toDataURL` + `<img>` avoids `dangerouslySetInnerHTML` entirely.
 */
export function QrCode({
  value,
  alt = 'QR code to join this File Drop session',
  className = '',
}: QrCodeProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setDataUrl(null);
    setFailed(false);

    void QRCode.toDataURL(value, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
      color: {
        dark: '#17181A',
        light: '#FFFFFF',
      },
    })
      .then((url) => {
        if (active) {
          setDataUrl(url);
        }
      })
      .catch(() => {
        if (active) {
          setFailed(true);
        }
      });

    return () => {
      active = false;
    };
  }, [value]);

  if (failed) {
    return (
      <div
        role="alert"
        className={`flex aspect-square w-full max-w-[280px] flex-col items-center justify-center gap-2 rounded-[10px] border border-error-border bg-error-soft p-6 text-center text-error sm:max-w-[304px] ${className}`}
      >
        <AlertCircle className="h-6 w-6" strokeWidth={1.75} aria-hidden="true" />
        <p className="text-base font-medium">Could not generate QR code</p>
        <p className="text-sm text-ink">Cancel and start a new session.</p>
      </div>
    );
  }

  return (
    <figure className={`flex flex-col items-center gap-3 ${className}`}>
      <div className="w-full max-w-[280px] rounded-[10px] border border-line bg-surface p-4 sm:max-w-[304px] sm:p-5">
        {dataUrl ? (
          <img src={dataUrl} alt={alt} width={320} height={320} className="block h-auto w-full" />
        ) : (
          <div
            role="status"
            aria-label="Generating QR code"
            className="aspect-square w-full rounded-[6px] bg-canvas"
          />
        )}
      </div>
      <figcaption className="text-center text-sm text-ink-muted">
        Scan with your phone camera to connect
      </figcaption>
    </figure>
  );
}
