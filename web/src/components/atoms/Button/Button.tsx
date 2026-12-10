import type { ButtonHTMLAttributes, Ref } from 'react';
import './Button.css';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'quiet';
type Props = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; busy?: boolean; ref?: Ref<HTMLButtonElement> };

/**
 * A real <button>. While `busy` it stays focusable and announces aria-busy instead of going disabled
 * (ui-ux.md UI-81), and ignores further clicks.
 */
export function Button({ variant = 'secondary', busy = false, type = 'button', className, onClick, children, ...rest }: Props) {
  return (
    <button
      {...rest}
      type={type}
      className={`btn btn--${variant}${className ? ` ${className}` : ''}`}
      aria-busy={busy || undefined}
      onClick={(e) => {
        if (busy) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
    >
      {children}
    </button>
  );
}
