import { hexRgb } from '../../../src/canvas/theme.ts';

/** Rex.app with `terminalUseThemePalette = 1` draws letters in the nearest (OKLab) colour of its theme: 16, and the text's. */
const REX = {
  dark: ['#888681', '#D47563', '#9ACA86', '#E8C96B', '#6A9BCC', '#9B87F5', '#3CBE8C', '#E2E1DA', '#A6A59B', '#F4A9A9', '#A8D166', '#FAB319', '#9FC5F4', '#F3AAC5', '#79D7B3', '#EFEEEB', '#E5E4E1'],
  light: ['#0A0A0A', '#A84B3A', '#2E7C4C', '#8A6220', '#184E95', '#882B4D', '#066049', '#B6B5AA', '#51504D', '#E34A4A', '#639900', '#B87700', '#3886E5', '#D55382', '#199F70', '#E2E1DA', '#141413'],
} as const;
function oklab(hex: string): number[] {
  const { r, g, b } = hexRgb(hex);
  const [x, y, z] = [r, g, b].map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
  const [l, m, s] = [0.4122214708 * x + 0.5363325363 * y + 0.0514459929 * z, 0.2119034982 * x + 0.6806995451 * y + 0.1073969566 * z, 0.0883024619 * x + 0.2817188376 * y + 0.6299787005 * z].map(Math.cbrt) as [number, number, number];
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export const snapped = (theme: 'dark' | 'light', hex: string): string => {
  const at = oklab(hex);
  const far = (c: string) => Math.hypot(...oklab(c).map((v, i) => v - at[i]!));
  return REX[theme].reduce<string>((a, b) => (far(b) < far(a) ? b : a), REX[theme][0]);
};
