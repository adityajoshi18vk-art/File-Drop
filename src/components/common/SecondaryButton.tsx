import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from './Button';

export interface SecondaryButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  size?: 'md' | 'lg';
  fullWidth?: boolean;
  tone?: 'default' | 'danger' | 'ghost';
  isLoading?: boolean;
  loadingLabel?: string;
  icon?: ReactNode;
}

export function SecondaryButton({
  size = 'lg',
  fullWidth = false,
  tone = 'default',
  isLoading = false,
  loadingLabel,
  disabled = false,
  icon,
  children,
  ...props
}: SecondaryButtonProps) {
  const variant = tone === 'danger' ? 'danger' : tone === 'ghost' ? 'ghost' : 'secondary';

  return (
    <Button
      variant={variant}
      size={size}
      fullWidth={fullWidth}
      disabled={disabled || isLoading}
      aria-busy={isLoading || undefined}
      icon={
        isLoading ? (
          <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" strokeWidth={1.75} />
        ) : (
          icon
        )
      }
      {...props}
    >
      {isLoading && loadingLabel ? loadingLabel : children}
    </Button>
  );
}
