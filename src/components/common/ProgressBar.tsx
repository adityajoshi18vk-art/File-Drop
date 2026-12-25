export interface ProgressBarProps {
  value: number;
  label: string;
  className?: string;
}

/**
 * Uses a native `<progress>` element styled via CSS so zero inline `style` attributes
 * are needed (compatible with strict `style-src 'self'` CSP with no `'unsafe-inline'`).
 */
export function ProgressBar({ value, label, className = '' }: ProgressBarProps) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));

  return (
    <div className={className}>
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <span className="text-base font-medium text-ink">{label}</span>
        <span className="tabular-nums text-base font-semibold text-ink">{clamped}%</span>
      </div>
      <progress
        aria-label={label}
        value={clamped}
        max={100}
        className="fd-progress block h-3 w-full overflow-hidden rounded-[10px] border border-line bg-canvas"
      >
        {clamped}%
      </progress>
    </div>
  );
}
