// Review the actual SVG paths (not a parallel set of icon mockups) at toolbar and enlarged sizes.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createJiti } from 'jiti';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const jiti = createJiti(import.meta.url, { jsx: { runtime: 'automatic' }, tsconfigPaths: true });
const { AtelierIcon, atelierKinds: names } = await jiti.import('../components/AtelierIcon.tsx');
const variants = [
  ['tasks', { busy: true }], ['tasks', { active: true }], ['artifacts', { active: true }], ['clock', { active: true }],
  ['folder', { active: true }], ['folder', { open: true }], ['folder', { open: true, active: true }],
  ['local', { open: true }], ['server', { open: true }], ['cloud', { open: true }],
  ['model', { active: true }], ['model', { open: true }], ['model', { busy: true }],
  ['panelRight', { active: true }], ['filter', { active: true }], ['git', { active: true }], ['pin', { active: true }],
  ['list', { active: true }], ['diff', { active: true }], ['thinking', { open: true }], ['automation', { open: true }],
  ['tools', { open: true }], ['refresh', { busy: true }],
];
const samples = [...names.map(name => [name, {}]), ...variants];
const html = samples.map(([kind, state]) => `<div>${[32, 14].map(size => renderToStaticMarkup(createElement(AtelierIcon, { kind, size, ...state }))).join('')}<small>${kind} ${Object.keys(state).join('+')}</small></div>`).join('');
const dir = 'test-results/atelier-icons';
await mkdir(dir, { recursive: true });
const browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined) });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 840 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.setContent(`<!doctype html><html><body><main>${html}</main></body></html>`);
  await page.addStyleTag({ content: await readFile('app/native-theme.css', 'utf8') });
  await page.addStyleTag({ content: `body{margin:0}main{display:grid;grid-template-columns:repeat(10,1fr);background:#f4f3f1;color:#222}html.dark main{background:#1c1c1c;color:#eee}main>div{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;align-content:center;gap:6px 10px;height:76px}small{width:100%;font:11px system-ui;text-align:center}` });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    const invalid = await page.locator('main svg').evaluateAll(icons => icons.filter(icon => {
      const b = icon.getBBox();
      const ink = getComputedStyle(icon).color;
      for (const shape of icon.querySelectorAll('path,circle,rect,polygon,line,ellipse,polyline')) {
        const { fill, stroke } = getComputedStyle(shape);
        if ([fill, stroke].some(paint => paint !== 'none' && paint !== ink)) return true;
      }
      // getBBox omits stroke width: a horizontal minus has zero geometric height.
      if ((!b.width && !b.height) || icon.getAttribute('aria-hidden') !== 'true') return true;
      // A rotated group's bounding rectangle includes empty corners. Check its actual outline.
      const inverse = icon.getScreenCTM().inverse();
      for (const shape of icon.querySelectorAll('path, circle, rect, polygon, line')) {
        const matrix = inverse.multiply(shape.getScreenCTM());
        const length = shape.getTotalLength();
        for (let i = 0; i <= 96; ++i) {
          const { x, y } = shape.getPointAtLength(length * i / 96).matrixTransform(matrix);
          if (x < -0.01 || y < -0.01 || x > 16.01 || y > 16.01) return true;
        }
      }
      return false;
    }).map(icon => icon.dataset.mark));
    await page.locator('main').screenshot({ path: `${dir}/${theme}.png` });
    assert.deepEqual(invalid, []);
  }
  const moving = page.locator('main [data-busy], main [data-mark="spinner"], main [data-mark="unread"]');
  const animations = () => moving.evaluateAll(icons => icons.map(icon => icon.getAnimations({ subtree: true }).length));
  assert.ok((await animations()).every(n => n === 0));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert.ok((await animations()).every(n => n > 0));
  assert.deepEqual(errors, []);
  console.log(`PASS: ${names.length} icons + ${variants.length} variants, 2 sizes, 2 themes. ${dir}`);
} finally { await browser.close(); }
