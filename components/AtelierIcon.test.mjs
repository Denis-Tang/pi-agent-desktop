import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { createJiti } from 'jiti';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const jiti = createJiti(import.meta.url, { jsx: { runtime: 'automatic' } });
const { agentMark, AtelierIcon, atelierKinds } = await jiti.import('./AtelierIcon.tsx');
const render = (kind, state = {}) => renderToStaticMarkup(createElement(AtelierIcon, { kind, ...state }));

test('only the message bulb lights up when expanded; the reasoning picker uses monochrome steps', async () => {
  const { ThinkingIcon } = await jiti.import('./ThinkingIcon.tsx');
  const bulb = active => renderToStaticMarkup(createElement(ThinkingIcon, { active }));
  assert.doesNotMatch(bulb(false), /#d4a017|drop-shadow|rgba/);
  assert.match(bulb(true), /#d4a017/);
  assert.match(bulb(true), /drop-shadow/);
  const steps = render('thinking');
  checkMark(steps);
  assert.equal(steps.match(/<rect /g)?.length, 3);
  assert.match(await readFile(new URL('./MessageView.tsx', import.meta.url), 'utf8'), /<ThinkingIcon active=\{expanded\}/);
  assert.match(await readFile(new URL('./ChatInput.tsx', import.meta.url), 'utf8'), /<AtelierIcon kind="thinking"/);
});

test('subagent icons distinguish cloud workspaces from local sessions', () => {
  assert.equal(agentMark(), 'agent');
  assert.equal(agentMark('/projects/cloud-workspaces/demo'), 'agent');
  assert.equal(agentMark('/agent/cloud-workspaces/0123456789abcdef'), 'cloudAgent');
  assert.equal(agentMark('D:\\agent\\cloud-workspaces\\0123456789abcdef'), 'cloudAgent');
});

function checkMark(svg) {
  assert.match(svg, /viewBox="0 0 16 16"/);
  assert.doesNotMatch(svg, /(?:fill|stroke)="(?!(?:none|currentColor)")|style=|filter=|<(?:image|use|foreignObject|\w*Gradient)\b/i, 'Use currentColor and geometric cutouts, not decoration');
}

test('Atelier: monochrome geometry is stable across states', () => {
  const digest = createHash('sha256');
  for (const kind of [...atelierKinds].sort()) {
    for (const state of [{}, { open: true }, { active: true }, { busy: true }]) {
      const svg = render(kind, state);
      checkMark(svg);
      digest.update(kind + svg.slice(svg.indexOf('>') + 1));
    }
  }
  // Review both sheets from node e2e/atelier-icons.mjs before accepting a new baseline.
  assert.equal(digest.digest('hex'), 'a45c99e50d48b2140a82042a26470876a6f0894f4acde8e3c0a3a2cd5bc0c4e9', 'Icon shapes changed: review node e2e/atelier-icons.mjs');
});

function standaloneMarks(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const marks = [];
  function visit(node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === 'svg') marks.push('svg');
    if (ts.isJsxText(node) && /^[✕×↻✓⚙★☆▾▸‹›↗]$/u.test(node.text.trim())) marks.push(node.text.trim());
    ts.forEachChild(node, visit);
  }
  visit(source);
  return marks;
}

test('UI marks use AtelierIcon; allow only existing logos, drop illustration, usage chart and original thinking bulb', async () => {
  const exceptions = new Set(['components/AtelierIcon.tsx', 'components/ArtifactCard.tsx', 'components/ProviderIcon.tsx', 'components/PluginsConfig.tsx', 'components/ChatWindow.tsx', 'components/ContextUsageRing.tsx', 'components/ThinkingIcon.tsx']);
  for (const dir of ['app', 'components']) {
    for (const rel of await readdir(dir, { recursive: true })) {
      if (!rel.endsWith('.tsx')) continue;
      const file = `${dir}/${rel.replaceAll('\\', '/')}`;
      const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
      if (!/<svg\b|[✕×↻✓⚙★☆▾▸‹›↗]/u.test(text)) continue;
      const marks = standaloneMarks(file, text);
      if (exceptions.has(file) && marks.includes('svg')) marks.splice(marks.indexOf('svg'), 1);
      assert.deepEqual(marks, [], `${file}: use AtelierIcon for UI symbols`);
    }
  }
});

test('rejects former multicolour paths and ad hoc controls, not text or keyboard labels', () => {
  assert.throws(() => checkMark(render('folder').replace('currentColor', 'var(--atelier-gold)')), /currentColor/);
  assert.deepEqual(standaloneMarks('Bad.tsx', '<button><svg/>×</button>'), ['svg', '×']);
  assert.deepEqual(standaloneMarks('Good.tsx', '<button><AtelierIcon kind="close"/>8 × 8 <kbd>Ctrl+↑</kbd></button>'), []);
});
