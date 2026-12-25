import { Wifi, WifiOff } from 'lucide-react';
import { useNetworkStatus } from '../../hooks/useNetworkStatus';

export function OfflineBanner() {
  const { isOnline, justReconnected } = useNetworkStatus();

  if (isOnline && !justReconnected) {
    return null;
  }

  if (!isOnline) {
    return (
      <div
        role="alert"
        className="border-b border-warning-border bg-warning-soft px-4 py-3 text-warning"
      >
        <p className="mx-auto flex max-w-4xl items-center justify-center gap-2 text-sm font-medium">
          <WifiOff className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          <span>
            You are offline. File Drop cannot create sessions, upload, or download files until you
            reconnect.
          </span>
        </p>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="border-b border-accent-border bg-accent-soft px-4 py-2.5 text-accent"
    >
      <p className="mx-auto flex max-w-4xl items-center justify-center gap-2 text-sm font-medium">
        <Wifi className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span>Back online. You can continue your transfer.</span>
      </p>
    </div>
  );
}
