import { Clock } from 'lucide-react';
import { formatCountdown } from '../../utils/format';

export interface CountdownTimerProps {
  secondsRemaining: number;
  className?: string;
}

export function CountdownTimer({ secondsRemaining, className = '' }: CountdownTimerProps) {
  const formatted = formatCountdown(secondsRemaining);
  const minutes = Math.floor(Math.max(0, secondsRemaining) / 60);
  const seconds = Math.max(0, secondsRemaining) % 60;
  const isLow = secondsRemaining <= 60;

  return (
    <span
      className={`inline-flex items-center gap-2 rounded-[10px] border px-3 py-1.5 text-sm font-medium ${
        isLow
          ? 'border-warning-border bg-warning-soft text-warning'
          : 'border-line bg-canvas text-ink'
      } ${className}`}
      aria-label={`Session expires in ${minutes} minutes and ${seconds} seconds`}
    >
      <Clock className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span className="tabular-nums">Expires in {formatted}</span>
    </span>
  );
}
