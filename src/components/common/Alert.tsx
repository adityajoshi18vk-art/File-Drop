import type { ReactNode } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from 'lucide-react';

export type AlertTone = 'info' | 'warning' | 'error' | 'success';

const ALERT_STYLES: Record<AlertTone, string> = {
  info: 'bg-canvas border-line text-ink',
  warning: 'bg-warning-soft border-warning-border text-warning',
  error: 'bg-error-soft border-error-border text-error',
  success: 'bg-accent-soft border-accent-border text-accent',
};

const ALERT_ICONS: Record<AlertTone, ReactNode> = {
  info: <Info className="h-5 w-5" strokeWidth={1.75} />,
  warning: <AlertTriangle className="h-5 w-5" strokeWidth={1.75} />,
  error: <AlertCircle className="h-5 w-5" strokeWidth={1.75} />,
  success: <CheckCircle2 className="h-5 w-5" strokeWidth={1.75} />,
};

export interface AlertProps {
  id?: string;
  tone: AlertTone;
  title: string;
  children?: ReactNode;
  className?: string;
}

export function Alert({ id, tone, title, children, className = '' }: AlertProps) {
  const role = tone === 'error' || tone === 'warning' ? 'alert' : 'status';

  return (
    <div
      id={id}
      role={role}
      className={`flex gap-3 rounded-[10px] border p-4 ${ALERT_STYLES[tone]} ${className}`}
    >
      <span className="mt-0.5 shrink-0" aria-hidden="true">
        {ALERT_ICONS[tone]}
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium leading-6">{title}</p>
        {children ? <div className="mt-1 text-base leading-6 text-ink">{children}</div> : null}
      </div>
    </div>
  );
}
