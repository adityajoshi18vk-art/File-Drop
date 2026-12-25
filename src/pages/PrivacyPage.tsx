import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { Alert } from '../components/common/Alert';

const PLACEHOLDER_MARKER = 'replace-with-';

function getAbuseContact(): string | null {
  const raw = (import.meta.env.VITE_CONTACT_EMAIL ?? '').trim();
  if (!raw || raw.toLowerCase().includes(PLACEHOLDER_MARKER)) {
    return null;
  }
  return raw;
}

export function PrivacyPage() {
  const contactEmail = getAbuseContact();

  return (
    <AppShell backTo="/">
      <div className="flex flex-col gap-6">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight text-ink">Privacy notice</h1>
          <p className="mt-2 text-base leading-6 text-ink-muted">
            What File Drop stores, when it is deleted, and what it does not protect against in v1.
          </p>
        </div>

        <Alert tone="warning" title="Files are not end-to-end encrypted in v1">
          Files travel over HTTPS and stay in private storage, but the server validates file types
          before delivery. The service operator can technically read uploaded files while they are
          stored. Do not use File Drop for ID documents, passwords, banking records, or private
          keys.
        </Alert>

        <Card padding="lg" aria-labelledby="data-collected-heading">
          <h2 id="data-collected-heading" className="text-lg font-semibold text-ink">
            What we collect
          </h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-base leading-6 text-ink-muted">
            <li>No account registration and no login.</li>
            <li>No intentional collection of names, email addresses, or phone numbers.</li>
            <li>
              Temporary session records contain hashed random tokens, a two-digit match number, file
              size, detected file type, and the display filename needed for downloading.
            </li>
            <li>
              Rate limiting stores hashed IP buckets only for short windows (10 minutes or 24 hours)
              and purges expired entries automatically.
            </li>
            <li>
              Application code does not log authorization headers, secrets, file contents, or
              original filenames.
            </li>
          </ul>
        </Card>

        <Card padding="lg" aria-labelledby="deletion-heading">
          <h2 id="deletion-heading" className="text-lg font-semibold text-ink">
            How long files stay
          </h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-base leading-6 text-ink-muted">
            <li>Every session expires 10 minutes after it is created.</li>
            <li>
              Tapping Done on the receiving computer immediately removes the file from private
              storage and clears file metadata from the database.
            </li>
            <li>
              If an immediate delete fails or a tab closes early, a scheduled cleanup job retries
              deletion every minute and removes expired and orphaned objects.
            </li>
            <li>
              Copies already saved to a shared computer remain until you delete them from the
              Downloads folder and empty the Recycle Bin.
            </li>
          </ul>
        </Card>

        <Card padding="lg" aria-labelledby="abuse-heading">
          <h2 id="abuse-heading" className="text-lg font-semibold text-ink">
            Report abuse
          </h2>
          <p className="mt-2 text-base leading-6 text-ink-muted">
            If you encounter illegal content, phishing links, or misuse of File Drop, contact the
            operator:
          </p>
          <p className="mt-3 rounded-[10px] border border-line bg-canvas px-4 py-3 text-base text-ink">
            {contactEmail ? (
              <a
                href={`mailto:${contactEmail}`}
                className="font-medium text-accent underline underline-offset-4"
              >
                {contactEmail}
              </a>
            ) : (
              <span className="text-ink-muted">
                Abuse contact address not configured yet (set{' '}
                <code className="font-mono text-sm">VITE_CONTACT_EMAIL</code> before deploying).
              </span>
            )}
          </p>
        </Card>
      </div>
    </AppShell>
  );
}
