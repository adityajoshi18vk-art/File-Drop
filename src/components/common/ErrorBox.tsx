import { AlertCircle } from 'lucide-react';
import { PrimaryButton } from './PrimaryButton';
import { SecondaryButton } from './SecondaryButton';

export interface ErrorBoxProps {
  id?: string;
  code?: string;
  title: string;
  message: string;
  nextStep?: string;
  primaryActionLabel?: string;
  onPrimaryAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  className?: string;
}

export function ErrorBox({
  id,
  code,
  title,
  message,
  nextStep,
  primaryActionLabel,
  onPrimaryAction,
  secondaryActionLabel,
  onSecondaryAction,
  className = '',
}: ErrorBoxProps) {
  return (
    <div
      id={id}
      role="alert"
      className={`rounded-[10px] border border-error-border bg-error-soft p-4 sm:p-5 ${className}`}
    >
      <div className="flex items-start gap-3">
        <AlertCircle
          className="mt-0.5 h-5 w-5 shrink-0 text-error"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-base font-semibold text-error">{title}</p>
            {code ? (
              <span className="rounded-[6px] border border-error-border bg-surface px-2 py-0.5 font-mono text-xs text-error">
                {code}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-base leading-6 text-ink">{message}</p>
          {nextStep ? (
            <p className="mt-2 text-sm leading-5 text-ink-muted">
              <strong className="font-medium text-ink">Next step:</strong> {nextStep}
            </p>
          ) : null}

          {primaryActionLabel || secondaryActionLabel ? (
            <div className="mt-4 flex flex-col gap-2 sm:flex-row">
              {primaryActionLabel && onPrimaryAction ? (
                <PrimaryButton size="md" onClick={onPrimaryAction}>
                  {primaryActionLabel}
                </PrimaryButton>
              ) : null}
              {secondaryActionLabel && onSecondaryAction ? (
                <SecondaryButton size="md" onClick={onSecondaryAction}>
                  {secondaryActionLabel}
                </SecondaryButton>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
