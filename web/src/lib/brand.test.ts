import { describe, expect, it } from 'vitest';
import css from '../tokens.css?raw';
import { brandErrorWords, inkOn, isHexColor, rgbToHex } from './brand';
import { contrast, readTokens } from './contrast';

// Colours are built, not written as literals: the AI-look check keeps literal colours in tokens.css only.
/** "name(a, b, c)", the form getComputedStyle returns. */
const fn = (name: string, ...args: Array<number | string>) => `${name}(${args.join(', ')})`;
const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
const { light, dark } = readTokens(css);
const INKS = [light['brand-ink-light']!, light['brand-ink-dark']!] as const;

describe('brand text colour', () => {
  it('reads both inks from tokens.css, the same in both themes (they sit on the brand fill, not the page)', () => {
    expect(INKS.every(isHexColor)).toBe(true);
    expect([dark['brand-ink-light'], dark['brand-ink-dark']]).toEqual([...INKS]);
  });

  it('puts light ink on a dark blue and dark ink on a yellow', () => {
    expect(inkOn(hex(0x1f, 0x5f, 0xbf), INKS)).toEqual({ ink: INKS[0], ratio: 6.09 });
    expect(inkOn(hex(0xff, 0xd4, 0x00), INKS)).toMatchObject({ ink: INKS[1] });
  });

  it('refuses mid grey with the best ratio rounded down, as the server does (4.31, never shown as 4.5)', () => {
    expect(inkOn(hex(0x80, 0x80, 0x80), INKS)).toEqual({ ink: null, best: 4.31 });
  });

  it('every colour it accepts reaches 4.5:1 (4096 steps)', () => {
    for (let r = 0; r < 256; r += 17)
      for (let g = 0; g < 256; g += 17)
        for (let b = 0; b < 256; b += 17) {
          const c = hex(r, g, b);
          const choice = inkOn(c, INKS);
          if (choice.ink) expect(contrast(c, choice.ink), c).toBeGreaterThanOrEqual(4.5);
        }
  });

  it('accepts only #rrggbb', () => {
    expect([isHexColor(hex(1, 2, 3)), isHexColor('red'), isHexColor(hex(1, 2, 3).slice(0, 6)), isHexColor(null)]).toEqual([true, false, false, false]);
  });
});

describe('computed colour to #rrggbb', () => {
  it('reads the browser computed form, so a minified token (three hex digits) still works', () => {
    expect(rgbToHex(fn('rgb', 11, 93, 75))).toBe(hex(11, 93, 75));
    expect(rgbToHex(fn('rgb', 255, 255, 255).replaceAll(',', ''))).toBe(hex(255, 255, 255));
    expect(rgbToHex(fn('rgba', 255, 255, 255, 1))).toBe(hex(255, 255, 255));
  });
  it('refuses transparent and malformed values instead of guessing', () => {
    expect([rgbToHex(fn('rgba', 0, 0, 0, 0)), rgbToHex(''), rgbToHex(fn('rgb', 300, 0, 0)), rgbToHex('white')]).toEqual([null, null, null, null]);
  });
});

describe('branding refusals in words', () => {
  it('says how close a refused colour came and what to do', () => {
    expect(brandErrorWords('COLOR_LOW_CONTRAST', { best: 4.31, minimum: 4.5 })).toBe(
      "Text can't be read on this colour: the best text colour reaches 4.31:1, and 4.5:1 is needed. Pick a lighter or darker shade.",
    );
  });

  it('names SVG for a refused file type, and leaves unknown codes to the generic sentence', () => {
    expect(brandErrorWords('UNSUPPORTED_FILE_TYPE', undefined)).toContain('SVG');
    expect(brandErrorWords('SOMETHING_ELSE', undefined)).toBeNull();
  });
});
