import { Link } from 'react-router-dom';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { ERROR_STATE_LIST } from '../data/mockStates';

const SCREEN_LINKS: ReadonlyArray<{ title: string; detail: string; to: string }> = [
  { title: 'Home', detail: 'Both devices — role selection and no-login workflow', to: '/' },
  {
    title: 'Waiting (PC)',
    detail: 'QR placeholder, match number, 10-minute timer, cancel',
    to: '/receive',
  },
  {
    title: 'Waiting — Phone connected (PC)',
    detail: 'Shows when a phone joined so the user can verify or cancel',
    to: '/receive/connected',
  },
  {
    title: 'Received (PC)',
    detail: 'File details, sender warning, download, and done actions',
    to: '/receive/received',
  },
  {
    title: 'Compose (Phone)',
    detail: 'File picker, size/type limits, text mode, match number check',
    to: '/send',
  },
  {
    title: 'Sending (Phone)',
    detail: 'Progress bar, percentage, cancel (sample preview)',
    to: '/send/sending?state=uploading',
  },
  {
    title: 'Sending — Idle (Phone)',
    detail: 'Empty state when no upload is active',
    to: '/send/sending',
  },
  {
    title: 'Sending — Retryable failure (Phone)',
    detail: 'Interrupted upload with retry action',
    to: '/send/sending?state=retryable-error',
  },
  {
    title: 'Finished (PC)',
    detail: 'Deletion confirmation and Recycle Bin reminder',
    to: '/finished?role=receiver',
  },
  {
    title: 'Finished (Phone)',
    detail: 'Sender completion confirmation',
    to: '/finished?role=sender',
  },
];

export function StatePreviewPage() {
  return (
    <AppShell maxWidth="wide" backTo="/">
      <div className="flex flex-col gap-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            Interface preview directory
          </h1>
          <p className="mt-2 text-base leading-6 text-ink-muted">
            Static UI review links using sample data. No backend or Supabase connection is active.
          </p>
        </div>

        <Card padding="md" aria-labelledby="screens-heading">
          <h2 id="screens-heading" className="text-lg font-semibold text-ink">
            Screens
          </h2>
          <ul className="mt-4 divide-y divide-line">
            {SCREEN_LINKS.map((item) => (
              <li key={item.to}>
                <Link
                  to={item.to}
                  className="flex flex-col gap-0.5 py-3 text-ink hover:text-accent sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
                >
                  <span className="text-base font-medium">{item.title}</span>
                  <span className="text-sm text-ink-muted">{item.detail}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>

        <Card padding="md" aria-labelledby="errors-heading">
          <h2 id="errors-heading" className="text-lg font-semibold text-ink">
            Error states
          </h2>
          <ul className="mt-4 divide-y divide-line">
            {ERROR_STATE_LIST.map((err) => (
              <li key={err.kind}>
                <Link
                  to={`/error?type=${err.kind}`}
                  className="flex flex-col gap-0.5 py-3 text-ink hover:text-accent sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
                >
                  <span className="text-base font-medium">{err.title}</span>
                  <span className="font-mono text-sm text-ink-muted">{err.code}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </AppShell>
  );
}
