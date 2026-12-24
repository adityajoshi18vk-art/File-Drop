import type { ReactNode } from 'react';

export type StatusTone = 'neutral' | 'accent' | 'warning' | 'error';

const TONE_CLASSES: Record<StatusTone, string> = {
  neutral: 'bg-canvas text-ink border-line',
  accent: 'bg-accent-soft text-accent border-accent-border',
  warning: 'bg-warning-soft text-warning border-warning-border',
  error: 'bg-error-soft text-error border-error-border',
};

export interface StatusBadgeProps {
  tone?: StatusTone;
  icon: ReactNode;
  children: ReactNode;
  className?: string;
}

export function StatusBadge({
  tone = 'neutral',
  icon,
  children,
  className = '',
}: StatusBadgeProps) {
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-[10px] border px-3 py-1.5 text-sm font-medium ${TONE_CLASSES[tone]} ${className}`}
    >
      <span className="shrink-0" aria-hidden="true">
        {icon}
      </span>
      <span>{children}</span>
    </span>
  );
}
