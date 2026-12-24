import { Clock } from 'lucide-react';
import { formatCountdown } from '../../utils/format';
import { useCountdown } from '../../hooks/useCountdown';

export interface CountdownProps {
  /** Static or initial seconds remaining. */
  secondsRemaining: number;
  /** Optional epoch milliseconds for live ticking. */
  expiresAtMs?: number;
  /** When false, ticks down once per second. */
  live?: boolean;
  /** Called once when countdown reaches 0. */
  onExpire?: () => void;
  className?: string;
}

export function Countdown({
  secondsRemaining,
  expiresAtMs,
  live = false,
  onExpire,
  className = '',
}: CountdownProps) {
  const timer = useCountdown({
    initialSeconds: secondsRemaining,
    expiresAtMs,
    paused: !live,
    onExpire,
  });

  const displaySeconds = live ? timer.secondsRemaining : Math.max(0, secondsRemaining);
  const formatted = formatCountdown(displaySeconds);
  const minutes = Math.floor(displaySeconds / 60);
  const seconds = displaySeconds % 60;
  const isExpired = displaySeconds <= 0;
  const isLow = displaySeconds > 0 && displaySeconds <= 60;

  return (
    <span
      className={`inline-flex items-center gap-2 rounded-[10px] border px-3 py-1.5 text-sm font-medium ${
        isExpired
          ? 'border-error-border bg-error-soft text-error'
          : isLow
            ? 'border-warning-border bg-warning-soft text-warning'
            : 'border-line bg-canvas text-ink'
      } ${className}`}
      aria-label={
        isExpired
          ? 'Session expired'
          : `Session expires in ${minutes} minutes and ${seconds} seconds`
      }
    >
      <Clock className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span className="tabular-nums">
        {isExpired ? 'Expired (00:00)' : `Expires in ${formatted}`}
      </span>
    </span>
  );
}
