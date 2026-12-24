import type { DeviceRole } from '../../types/transfer';

export interface MatchNumberPanelProps {
  matchNumber: string;
  role: DeviceRole;
  className?: string;
}

export function MatchNumberPanel({ matchNumber, role, className = '' }: MatchNumberPanelProps) {
  const instruction =
    role === 'receiver'
      ? 'Check that your phone shows this same two-digit number before tapping Send.'
      : 'Check that the computer screen shows this same two-digit number before tapping Send.';

  return (
    <div
      className={`rounded-[10px] border border-line bg-canvas p-4 sm:p-5 ${className}`}
      aria-labelledby="match-number-label"
    >
      <div className="flex items-center justify-between gap-4">
        <div>
          <p id="match-number-label" className="text-sm font-medium text-ink-muted">
            Match number
          </p>
          <p className="mt-1 text-base text-ink leading-6">{instruction}</p>
        </div>
        <span
          className="tabular-nums shrink-0 rounded-[10px] border border-line-strong bg-surface px-4 py-2 text-4xl font-semibold tracking-tight text-ink sm:text-5xl"
          aria-label={`Match number ${matchNumber.split('').join(' ')}`}
        >
          {matchNumber}
        </span>
      </div>
      <p className="mt-3 text-sm text-ink-muted leading-5">
        Visual check only. It helps confirm you scanned the right QR code, and it is not a password
        or security code.
      </p>
    </div>
  );
}
