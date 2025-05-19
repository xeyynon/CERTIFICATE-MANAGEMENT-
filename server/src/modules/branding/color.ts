// Brand colour rules (lane S3). The colour fills the primary button on the verify and holder pages and the rule
// under the e-mail header; text on it must reach WCAG 4.5:1. Same rule as web/src/lib/brand.ts.

/** Text candidates on a brand fill: white, and the app's dark ink (web/src/tokens.css --brand-ink-dark). */
export const TEXT_ON_BRAND = ['#ffffff', '#1b1c1f'] as const;
export const MIN_CONTRAST = 4.5;

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const f = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The candidate with the higher contrast on `color`, or null when even that one stays under 4.5:1 (mid tones
 * such as #808080: white gives 3.94, the dark ink 4.31). `best` is that ratio, rounded down to 2 places.
 */
export function textColorFor(color: string): { textColor: (typeof TEXT_ON_BRAND)[number] | null; best: number } {
  const [first, second] = TEXT_ON_BRAND.map((t) => ({ t, r: contrast(color, t) }));
  const pick = first!.r >= second!.r ? first! : second!;
  return { textColor: pick.r >= MIN_CONTRAST ? pick.t : null, best: Math.floor(pick.r * 100) / 100 };
}
