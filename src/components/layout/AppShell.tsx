import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { LockOpen } from 'lucide-react';
import { Header } from './Header';
import { OfflineBanner } from '../common/OfflineBanner';

export interface AppShellProps {
  children: ReactNode;
  maxWidth?: 'narrow' | 'wide';
  backTo?: string;
  backLabel?: string;
  showHost?: boolean;
}

export function AppShell({
  children,
  maxWidth = 'narrow',
  backTo,
  backLabel = 'Back to home',
  showHost = false,
}: AppShellProps) {
  const widthClass = maxWidth === 'wide' ? 'max-w-4xl' : 'max-w-xl';

  return (
    <div className="flex min-h-screen flex-col bg-canvas text-ink">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-[10px] focus:border focus:border-accent focus:bg-surface focus:px-4 focus:py-2 focus:text-ink"
      >
        Skip to main content
      </a>

      <Header maxWidth={maxWidth} backTo={backTo} backLabel={backLabel} showHost={showHost} />

      <OfflineBanner />

      <main
        id="main-content"
        className={`mx-auto flex w-full flex-1 flex-col ${widthClass} px-4 py-6 sm:px-6 sm:py-8`}
      >
        {children}
      </main>

      <footer className="border-t border-line bg-canvas">
        <div
          className={`mx-auto flex w-full ${widthClass} flex-col gap-3 px-4 py-5 text-sm text-ink-muted sm:flex-row sm:items-center sm:justify-between sm:px-6`}
        >
          <p className="inline-flex items-start gap-2 leading-5">
            <LockOpen className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span>
              No login required. Files delete after 10 minutes or on Done. Not end-to-end encrypted
              in v1.
            </span>
          </p>
          <div className="flex shrink-0 items-center gap-4">
            <Link
              to="/privacy"
              className="font-medium text-ink-muted underline underline-offset-4 hover:text-ink"
            >
              Privacy
            </Link>
            <Link
              to="/states"
              className="font-medium text-ink-muted underline underline-offset-4 hover:text-ink"
            >
              Preview states
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
