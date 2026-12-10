import { describe, expect, it } from 'vitest';
import css from './tokens.css?raw';
import { contrast, readTokens } from './lib/contrast';

// ui-visual.md UI-33 (text >= 4.5:1) and UI-36 (field edges >= 3:1), both themes, on every surface the
// pair is used on. Fix the token, never the threshold.
const { light, dark } = readTokens(css);
const TEXT_PAIRS: Array<[string, string]> = [
  ['text', 'bg'], ['text', 'surface'], ['text', 'surface-sunken'], ['text', 'canvas-backdrop'],
  ['text-muted', 'bg'], ['text-muted', 'surface'], ['text-muted', 'surface-sunken'], ['text-muted', 'canvas-backdrop'],
  ['accent', 'bg'], ['accent', 'surface'], ['accent', 'surface-sunken'],
  ['ok', 'bg'], ['ok', 'surface'],
  ['danger', 'bg'], ['danger', 'surface'], ['danger', 'surface-sunken'],
  ['on-accent', 'accent'], ['on-danger', 'danger'],
];
const EDGE_PAIRS: Array<[string, string]> = [
  ['field-line', 'bg'], ['field-line', 'surface'], ['field-line', 'bg-input'],
  ['focus', 'bg'], ['focus', 'surface'], ['accent', 'canvas-backdrop'],
];

for (const [name, t] of [['light', light], ['dark', dark]] as const) {
  describe(`${name} theme contrast`, () => {
    it.each(TEXT_PAIRS)('%s on %s is at least 4.5:1', (fg, bg) => {
      expect(t[fg], `--${fg} missing`).toBeDefined();
      expect(t[bg], `--${bg} missing`).toBeDefined();
      expect(contrast(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(4.5);
    });
    it.each(EDGE_PAIRS)('%s against %s is at least 3:1', (fg, bg) => {
      expect(contrast(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(3);
    });
  });
}

it('defines every light colour token in dark too, so no surface keeps a light value', () => {
  expect(Object.keys(dark).sort()).toEqual(Object.keys(light).sort());
});
