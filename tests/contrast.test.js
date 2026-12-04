/**
 * Contrast contract for the dark-green identity.
 *
 * The project deliberately uses translucent-looking surfaces; text legibility was
 * measured to be the weak point of earlier versions, so the palette is now pinned
 * by an automated check instead of by taste.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CSS_PATH = fileURLToPath(new URL('../public/css/app.css', import.meta.url));

function srgbToLinear(value) {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex) {
  const clean = hex.trim().replace('#', '');
  const full = clean.length === 3 ? [...clean].map((c) => c + c).join('') : clean;
  const [r, g, b] = full.match(/../g).map((pair) => srgbToLinear(parseInt(pair, 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

async function tokens() {
  const css = await readFile(CSS_PATH, 'utf8');
  const root = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')));
  const map = {};
  for (const [, name, value] of root.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{3,8})/g)) {
    map[name] = value;
  }
  return { css, map };
}

test('palette tokens meet WCAG AA with margin (AAA for body copy)', async () => {
  const { map } = await tokens();
  for (const key of ['text', 'text-2', 'muted', 'mint', 'surface', 'surface-2', 'panel', 'panel-2', 'bg', 'bg-2']) {
    assert.ok(map[key], `token --${key} is missing`);
  }

  const checks = [
    // [foreground, background, minimum, what]
    ['text', 'bg', 7, 'body copy on page background (AAA)'],
    ['text', 'surface', 7, 'body copy on a card (AAA)'],
    ['text-2', 'surface', 7, 'archive descriptions on a card (AAA)'],
    ['text-2', 'surface-2', 7, 'descriptions on the lighter card stop'],
    ['text-2', 'panel', 7, 'descriptions inside a panel'],
    ['muted', 'surface', 4.5, 'metadata and hints (AA)'],
    ['muted', 'panel', 4.5, 'panel hints (AA)'],
    ['mint', 'surface', 7, 'titles (AAA)'],
    ['green', 'bg', 4.5, 'accents and links (AA)'],
    ['green-dim', 'bg', 4.5, 'eyebrow labels (AA)'],
    // Salon (messagerie) : bulles, pastilles système et code du salon.
    ['text-2', 'bg-2', 7, 'salon thread text on the conversation background'],
    ['text', 'panel-2', 7, 'file name in my own bubble'],
    ['text-2', 'panel-2', 7, 'file status in my own bubble'],
    ['muted', 'panel-2', 4.5, 'bubble time in my own bubble'],
    ['green', 'surface', 4.5, 'room code and author name on a card'],
    ['green', 'surface-2', 4.5, 'author name in a received bubble']
  ];

  for (const [fg, bg, min, label] of checks) {
    const ratio = contrast(map[fg], map[bg]);
    assert.ok(
      ratio >= min,
      `${label}: --${fg} (${map[fg]}) on --${bg} (${map[bg]}) is ${ratio.toFixed(2)}:1, expected ≥ ${min}:1`
    );
  }
});

test('reading surfaces stay opaque and descriptions use the high-contrast token', async () => {
  const { css } = await tokens();
  const rule = (selector) => {
    const start = css.indexOf(`\n${selector} {`);
    assert.notEqual(start, -1, `${selector} rule not found`);
    return css.slice(start, css.indexOf('}', start));
  };

  for (const selector of ['.card', '.panel', '.stat', '.chip']) {
    assert.ok(
      !/rgba\(/.test(rule(selector)),
      `${selector} keeps a translucent background: the grid and the radial glow show through and flatten the text`
    );
  }

  for (const selector of ['.card__desc', '.section-note', '.view-head p']) {
    assert.match(rule(selector), /color:\s*var\(--text-2\)/, `${selector} must use --text-2`);
  }
  // Plus de gris codé en dur : le pied de page utilisait #6c9686, hors palette.
  assert.match(rule('.footer'), /color:\s*var\(--muted\)/, '.footer must use --muted');

  // Planchers de taille : un texte secondaire sous 11px devient illisible sur mobile.
  const floors = {
    '.card__desc': 0.9,
    '.view-head p': 0.92,
    '.section-note': 0.8,
    '.card__meta': 0.74,
    '.stat__label': 0.7,
    '.stat__note': 0.74
  };
  for (const [selector, min] of Object.entries(floors)) {
    const size = Number(rule(selector).match(/font-size:\s*([\d.]+)rem/)?.[1]);
    assert.ok(size >= min, `${selector} is ${size}rem, expected ≥ ${min}rem for readability`);
  }
});
