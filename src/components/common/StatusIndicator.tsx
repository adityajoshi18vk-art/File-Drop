import type { ReactNode } from 'react';
import { StatusBadge, type StatusTone } from './StatusBadge';

export interface StatusIndicatorProps {
  tone?: StatusTone;
  icon: ReactNode;
  live?: boolean;
  children: ReactNode;
  className?: string;
}

export function StatusIndicator({
  tone = 'neutral',
  icon,
  live = true,
  children,
  className = '',
}: StatusIndicatorProps) {
  return (
    <div
      role={live ? 'status' : undefined}
      aria-live={live ? 'polite' : undefined}
      className={`inline-flex ${className}`}
    >
      <StatusBadge tone={tone} icon={icon}>
        {children}
      </StatusBadge>
    </div>
  );
}
