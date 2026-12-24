import { Link } from 'react-router-dom';
import { ArrowLeft, ArrowUpRight } from 'lucide-react';

export interface HeaderProps {
  maxWidth?: 'narrow' | 'wide';
  backTo?: string;
  backLabel?: string;
  showHost?: boolean;
}

export function Header({
  maxWidth = 'narrow',
  backTo,
  backLabel = 'Back to home',
  showHost = false,
}: HeaderProps) {
  const host = typeof window !== 'undefined' ? window.location.host : 'filedrop.local';
  const widthClass = maxWidth === 'wide' ? 'max-w-4xl' : 'max-w-xl';

  return (
    <header className="border-b border-line bg-surface">
      <div
        className={`mx-auto flex w-full ${widthClass} items-center justify-between gap-4 px-4 py-4 sm:px-6`}
      >
        <Link
          to="/"
          className="inline-flex items-center gap-2.5 rounded-[10px] text-ink no-underline"
        >
          <span
            className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-accent text-white"
            aria-hidden="true"
          >
            <ArrowUpRight className="h-5 w-5" strokeWidth={2} />
          </span>
          <span className="text-lg font-semibold tracking-tight">File Drop</span>
        </Link>

        <div className="flex items-center gap-3">
          {showHost ? (
            <span
              className="hidden rounded-[10px] border border-line bg-canvas px-3 py-1 text-sm text-ink-muted sm:inline-flex"
              aria-label={`Current site domain: ${host}`}
            >
              {host}
            </span>
          ) : null}
          {backTo ? (
            <Link
              to={backTo}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-[10px] px-2 text-sm font-medium text-ink-muted hover:text-ink"
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              <span>{backLabel}</span>
            </Link>
          ) : null}
        </div>
      </div>
    </header>
  );
}
