import { describe, expect, it } from 'vitest';

import { LOGOS } from './logos';

// The tile behind a mark: --surface-2 in the light theme and the dark.
const TILE = ['#F0F0ED', '#212226'];

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe('brand marks', () => {
  it.each(Object.entries(LOGOS))('%s shows on both themes', (_, mark) => {
    expect(mark.path).toMatch(/^[Mm]/);
    for (const theme of [0, 1]) {
      const colour = mark.color?.[theme];
      if (!colour) continue; // drawn in the text's colour
      const behind = mark.tile ?? TILE[theme]!;
      // the dark theme's tile is darker than the light's is light, so a mark needs more to stand off it
      expect(contrast(colour, behind)).toBeGreaterThanOrEqual(mark.tile ? 4.5 : theme ? 4.6 : 3.2);
    }
  });
});
