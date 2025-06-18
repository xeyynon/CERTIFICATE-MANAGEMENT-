import type { ReactNode } from 'react';
import './Icon.css';

export type IconName = 'empty-ring' | 'part-ring' | 'check' | 'slash-ring' | 'warning' | 'menu' | 'copy';

const PATHS: Record<IconName, ReactNode> = {
  'empty-ring': <circle cx="8" cy="8" r="5.5" />,
  'part-ring': (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5H8z" className="icon__fill" />
    </>
  ),
  check: <path d="M3.5 8.5l3 3 6-7" />,
  'slash-ring': (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M4.2 11.8l7.6-7.6" />
    </>
  ),
  warning: (
    <>
      <path d="M8 2.2l6.2 11H1.8z" />
      <path d="M8 6.5v3M8 11.4v.1" />
    </>
  ),
  menu: <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 3.5v-.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.5" />
    </>
  ),
};

/** 16 px single-weight SVG icon in currentColor. Decorative unless given a label. */
export function Icon({ name, label }: { name: IconName; label?: string }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden={label ? undefined : true} role={label ? 'img' : undefined} aria-label={label}>
      {PATHS[name]}
    </svg>
  );
}
