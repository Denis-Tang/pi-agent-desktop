import assert from "node:assert/strict";
import {mkdir} from 'node:fs/promises';

// Compare the same focused editor across execution modes. Ignore its absolute
// position, the translated placeholder and the enabled/disabled send color.
export async function captureEditor(page) {
  const input = page.locator('.chat-composer textarea');
  await input.focus();
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const snapshot = await input.evaluate(text => {
    const card = text.closest('.chat-composer');
    const outer = card.getBoundingClientRect();
    const bounds = node => {
      const r = node.getBoundingClientRect();
      return [r.x - outer.x, r.y - outer.y, r.width, r.height].map(Math.round);
    };
    const field = getComputedStyle(text), shell = getComputedStyle(card);
    return {
      focused: text === document.activeElement, coarse: matchMedia('(pointer: coarse)').matches,
      outline: field.outlineStyle, border: field.borderStyle, resize: field.resize,
      font: [field.fontFamily, field.fontSize, field.lineHeight, field.color],
      card: bounds(card), radius: shell.borderRadius, stroke: shell.borderWidth,
      background: shell.backgroundColor, shadow: shell.boxShadow,
      // Local-only / @ # shortcuts reserve horizontal space when empty.
      text: bounds(text).filter((_, axis) => axis !== 2),
      attach: bounds(card.querySelector('.composer-attach-button svg')),
      send: bounds(card.querySelector('.composer-send-button')),
    };
  });
  assert.ok(snapshot.focused, 'Check the focus-visible state, not a blurred field');
  assert.equal(snapshot.outline, 'none', 'No inner focus rectangle');
  assert.equal(snapshot.border, 'none', 'Only the rounded composer has a border');
  assert.equal(snapshot.resize, 'none', 'No native resize grip');
  const size = snapshot.coarse ? 44 : 36;
  assert.equal(snapshot.radius, `${size / 2 + 11}px`);
  assert.equal(snapshot.stroke, '1px');
  assert.deepEqual(snapshot.send.slice(2), [size, size]);
  return snapshot;
}

export async function checkComposerGeometry(page, suite = 'composer') {
  await mkdir('test-results/ui-send', {recursive:true});
  const input = page.locator(".chat-input-textarea");
  const previousDraft = await input.inputValue();
  await captureEditor(page);
  const card = page.locator('.chat-composer');
  const previousSize = await card.evaluate(el => el.style.getPropertyValue('--chat-content-font-size'));
  const heights = [];
  try {
    // Empty placeholder, entered text and the first line of a tall draft must
    // stay centered on the SVG, across the supported font-size range.
    for (const size of [12, 14, 20, 24]) {
      await card.evaluate((el, size) => el.style.setProperty('--chat-content-font-size', `${size}px`), size);
      for (const draft of ['', '给 Pi 发消息…', 'First line\nSecond line\nThird line']) {
        await input.fill(draft);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const alignment = await card.evaluate(el => {
          const text = el.querySelector('textarea'), svg = el.querySelector('.composer-attach-button svg');
          const style = getComputedStyle(text), box = text.getBoundingClientRect(), icon = svg.getBoundingClientRect();
          return { delta: icon.y + icon.height / 2 - (box.y + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2),
            placeholderLine: parseFloat(getComputedStyle(text, '::placeholder').lineHeight), line: parseFloat(style.lineHeight),
            overflow: text.scrollHeight - text.clientHeight };
        });
        assert.ok(Math.abs(alignment.delta) < 0.6, `Attach and first line must align at ${size}px: ${JSON.stringify(alignment)}`);
        assert.ok(Math.abs(alignment.placeholderLine - alignment.line) < 0.1, 'Placeholder must use the actual text line height');
        if (!draft) assert.ok(alignment.overflow <= 1, `Empty input must not have a vertical scrollbar at ${size}px / ${page.viewportSize().width}px: ${JSON.stringify(alignment)}`);
        if (size === 14) {
          const theme=await page.locator('html').evaluate(el=>el.classList.contains('dark')?'dark':'light');
          const width=page.viewportSize().width;
          await card.screenshot({path:`test-results/ui-send/${suite}-alignment-${theme}-${width}-${draft.includes('\n')?'multiline':draft?'text':'empty'}.png`});
        }
      }
    }
    await card.evaluate((el, size) => size ? el.style.setProperty('--chat-content-font-size', size) : el.style.removeProperty('--chat-content-font-size'), previousSize);
    for (const draft of ["Short draft", "First line\nSecond line\nThird line\nFourth line", "A long draft that wraps naturally. ".repeat(80), "Short again"]) {
      await input.fill(draft);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const geometry = await page.locator(".chat-composer").evaluate((card) => {
        const button = card.querySelector(".composer-send-button");
        const outer = card.getBoundingClientRect();
        const inner = button.getBoundingClientRect();
        const radius = parseFloat(getComputedStyle(card).borderBottomRightRadius);
        return {
          height: outer.height,
          width: inner.width,
          buttonHeight: inner.height,
          radius,
          dx: outer.right - radius - (inner.left + inner.width / 2),
          dy: outer.bottom - radius - (inner.top + inner.height / 2),
        };
      });
      assert.ok(Math.abs(geometry.width - geometry.buttonHeight) < 0.5, "Send must remain circular");
      assert.ok(Math.abs(geometry.dx) < 0.5, `Horizontal arc centers must coincide: ${JSON.stringify(geometry)}`);
      assert.ok(Math.abs(geometry.dy) < 0.5, `Vertical arc centers must coincide after resizing: ${JSON.stringify(geometry)}`);
      heights.push(geometry.height);
    }
    assert.ok(heights[1] > heights[0], "Newlines must grow the input card");
    assert.ok(heights[2] >= heights[1], "Wrapped text must preserve the geometry through the height limit");
    assert.ok(Math.abs(heights[3] - heights[0]) < 0.5, "Removing newlines must shrink the card back");
  } finally {
    await card.evaluate((el, size) => size ? el.style.setProperty('--chat-content-font-size', size) : el.style.removeProperty('--chat-content-font-size'), previousSize);
    await input.fill(previousDraft);
  }
}
