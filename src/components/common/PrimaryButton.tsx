import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from './Button';

export interface PrimaryButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  size?: 'md' | 'lg';
  fullWidth?: boolean;
  isLoading?: boolean;
  loadingLabel?: string;
  icon?: ReactNode;
}

export function PrimaryButton({
  size = 'lg',
  fullWidth = false,
  isLoading = false,
  loadingLabel,
  disabled = false,
  icon,
  children,
  ...props
}: PrimaryButtonProps) {
  return (
    <Button
      variant="primary"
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
