import { Link, type LinkProps } from 'react-router';
import type { ButtonVariant } from '../Button/Button';
import '../Button/Button.css';

/** A navigation that looks like a button (it goes somewhere; it does not act). */
export function ButtonLink({ variant = 'secondary', className, ...rest }: LinkProps & { variant?: ButtonVariant }) {
  return <Link {...rest} className={`btn btn--${variant}${className ? ` ${className}` : ''}`} />;
}
