import { AlertTriangle, Trash2 } from 'lucide-react';

export interface SafetyChecklistProps {
  variant: 'open-warning' | 'text-warning' | 'cleanup-reminder';
  className?: string;
}

export function SafetyChecklist({ variant, className = '' }: SafetyChecklistProps) {
  if (variant === 'open-warning') {
    return (
      <div
        role="note"
        className={`flex gap-3 rounded-[10px] border border-warning-border bg-warning-soft p-4 ${className}`}
      >
        <AlertTriangle
          className="mt-0.5 h-5 w-5 shrink-0 text-warning"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="text-base font-medium text-warning">Only open files you expect</p>
          <p className="mt-1 text-base leading-6 text-ink">
            Check the file name and size before opening it on this computer. If you did not send
            this file, tap Done to delete it without downloading.
          </p>
        </div>
      </div>
    );
  }

  if (variant === 'text-warning') {
    return (
      <div
        role="note"
        className={`flex gap-3 rounded-[10px] border border-warning-border bg-warning-soft p-4 ${className}`}
      >
        <AlertTriangle
          className="mt-0.5 h-5 w-5 shrink-0 text-warning"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="text-base font-medium text-warning">Check shared text carefully</p>
          <p className="mt-1 text-base leading-6 text-ink">
            Review shared text before opening links or copying content.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      role="note"
      className={`rounded-[10px] border border-warning-border bg-warning-soft p-4 sm:p-5 ${className}`}
    >
      <div className="flex items-start gap-3">
        <Trash2
          className="mt-0.5 h-5 w-5 shrink-0 text-warning"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="text-base font-medium text-warning">Before you leave this computer</p>
          <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-base leading-6 text-ink">
            <li>Delete the file from the Downloads folder.</li>
            <li>Empty the Recycle Bin or Trash.</li>
            <li>Close this browser tab.</li>
          </ol>
        </div>
      </div>
    </div>
  );
}
