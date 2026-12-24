import type { HTMLAttributes, ReactNode } from 'react';

export interface CardProps extends HTMLAttributes<HTMLElement> {
  as?: 'div' | 'section' | 'article';
  padding?: 'sm' | 'md' | 'lg';
  children: ReactNode;
}

const PADDING_CLASSES: Record<NonNullable<CardProps['padding']>, string> = {
  sm: 'p-4',
  md: 'p-6',
  lg: 'p-6 sm:p-8',
};

export function Card({
  as: Tag = 'section',
  padding = 'md',
  className = '',
  children,
  ...props
}: CardProps) {
  return (
    <Tag
      className={`rounded-[10px] border border-line bg-surface shadow-[var(--shadow-card)] ${PADDING_CLASSES[padding]} ${className}`}
      {...props}
    >
      {children}
    </Tag>
  );
}
