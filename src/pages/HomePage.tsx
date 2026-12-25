import { MonitorDown, Smartphone, ShieldCheck } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Card } from '../components/common/Card';
import { LinkButton } from '../components/common/Button';

export function HomePage() {
  return (
    <AppShell>
      <div className="flex flex-1 flex-col justify-center gap-6 py-2 sm:py-6">
        <div className="space-y-3">
          <h1 className="text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
            Move a file to a shared computer without signing in
          </h1>
          <p className="text-base leading-7 text-ink-muted">
            Open Receive on the computer, scan the QR code with your phone, and download your file.
            No account, app install, or USB drive needed.
          </p>
        </div>

        <Card padding="lg" aria-label="Choose device role">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col justify-between gap-4 rounded-[10px] border border-line bg-canvas p-5">
              <div>
                <h2 className="text-lg font-semibold text-ink">On the computer</h2>
                <p className="mt-1 text-base leading-6 text-ink-muted">
                  Show a QR code to receive one file or snippet.
                </p>
              </div>
              <LinkButton
                to="/receive"
                variant="primary"
                size="lg"
                fullWidth
                icon={<MonitorDown className="h-5 w-5" strokeWidth={1.75} />}
              >
                Receive
              </LinkButton>
              <LinkButton to="/collect" variant="ghost" size="md" fullWidth>
                Collect with a 6-digit code
              </LinkButton>
            </div>

            <div className="flex flex-col justify-between gap-4 rounded-[10px] border border-line bg-canvas p-5">
              <div>
                <h2 className="text-lg font-semibold text-ink">On your phone</h2>
                <p className="mt-1 text-base leading-6 text-ink-muted">
                  Pick a file up to 25 MB or paste text to send.
                </p>
              </div>
              <LinkButton
                to="/send"
                variant="secondary"
                size="lg"
                fullWidth
                icon={<Smartphone className="h-5 w-5" strokeWidth={1.75} />}
              >
                Send
              </LinkButton>
              <LinkButton to="/send/code" variant="ghost" size="md" fullWidth>
                Upload first, get a code
              </LinkButton>
            </div>
          </div>
        </Card>

        <Card padding="md" aria-labelledby="how-it-works-heading">
          <h2 id="how-it-works-heading" className="text-base font-semibold text-ink">
            How the transfer works
          </h2>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-base leading-6 text-ink-muted">
            <li>Tap Receive on the shared computer to get a QR code and a 2-digit match number.</li>
            <li>Scan the code with your phone camera and verify the match number matches.</li>
            <li>Upload the file, download it on the computer, then tap Done to delete it.</li>
          </ol>
          <div className="mt-4 flex items-start gap-2.5 border-t border-line pt-4 text-sm leading-5 text-ink-muted">
            <ShieldCheck
              className="mt-0.5 h-4 w-4 shrink-0 text-accent"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <p>
              No names, emails, or accounts are collected. Sessions expire after 10 minutes and
              files are deleted when you tap Done. Files are not end-to-end encrypted in v1, so do
              not send ID documents or passwords.
            </p>
          </div>
        </Card>
      </div>
    </AppShell>
  );
}
