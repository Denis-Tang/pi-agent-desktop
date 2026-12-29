import assert from 'node:assert/strict';
import { build } from 'esbuild';
import JSZip from 'jszip';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { createJiti } from 'jiti';
import { captureEditor, checkComposerGeometry } from './composer-geometry.mjs';

const dir = 'test-results/composer-outbox';
await mkdir(dir, { recursive: true });
await build({ entryPoints: ['e2e/composer-outbox.fixture.jsx'], bundle: true, platform: 'browser', format: 'iife', outfile: dir + '/fixture.js', define: { 'process.env': '{"NODE_ENV":"production"}' }, jsx: 'automatic', logLevel: 'warning' });
const css = (await Promise.all(['app/globals.css', 'app/settings.css', 'app/native-theme.css'].map(path => readFile(path, 'utf8')))).map(css => css.replace(/^@import[^;]*;/gm, '')).join('\n');
const js = await readFile(dir + '/fixture.js');
const { AgentSessionWrapper } = await createJiti(import.meta.url, { tsconfigPaths: true }).import('../lib/rpc-manager.ts');
let current;
function makeSession() {
  let active = true, complete;
  const listeners = new Set(), clients = new Set(), sent = [];
  const inner = {
    sessionId: randomUUID(), sessionFile: '', agent: { state: {} },
    get isStreaming() { return active; }, get isIdle() { return !active; },
    isBashRunning: false, isCompacting: false, extensionRunner: {},
    settingsManager: { getDefaultTools: () => [] }, sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, dispose() {},
    emit(event) { listeners.forEach(fn => fn(event)); },
    finish() { inner.emit({ type: 'agent_end' }); active = false; inner.emit({ type: 'agent_settled' }); complete?.(); complete = undefined; },
    async abort() { inner.finish(); },
    async prompt(message, options) {
      sent.push({ message, behavior: options.streamingBehavior, images: options.images });
      options.preflightResult(active ? 'queued' : 'started');
      if (active) return;
      active = true; inner.emit({ type: 'agent_start' });
      return new Promise(resolve => { complete = resolve; });
    },
  };
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.onEvent(() => clients.forEach(response => response.write('data: {}\n\n')));
  wrapper.start();
  return { wrapper, inner, clients, sent };
}
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url, 'http://fixture').pathname;
    if (path === '/api/agent/running/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const activity = [
        ['shell', 'current', 'npm'], ['agent', 'current', '复查空白页修复'], ['session', 'other'],
        ['session', 'photos'], ['shell', 'current', 'node'], ['session', 'current'],
      ].map(([kind, owner, label], i) => ({ id: String(i), kind, owner, label, startedAt: Date.now() - 90000, status: 'running' }));
      const publish = () => response.write(`data: ${JSON.stringify({type: 'running', activity})}\n\n`);
      current.finishActivity = id => { Object.assign(activity[id], { status: 'aborted', finishedAt: Date.now() }); publish(); };
      publish(); return;
    }
    if (path === '/api/agent/tasks') {
      if (request.method === 'POST') {
        let body = ''; for await (const chunk of request) body += chunk;
        const { action, id } = JSON.parse(body);
        assert.equal(action, 'stop'); assert.equal(id, '0'); current.finishActivity(id);
      }
      response.end(JSON.stringify({ command: 'npm test', output: '42 / 56' })); return;
    }
    if (path === '/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      response.write('data: {}\n\n'); const owner = current; owner.clients.add(response); request.on('close', () => owner.clients.delete(response)); return;
    }
    if (path === '/state') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(await current.wrapper.send({ type: 'get_state' }))); return; }
    if (path === '/command') {
      let body = ''; for await (const chunk of request) body += chunk;
      const data = await current.wrapper.send(JSON.parse(body)); response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ data })); return;
    }
    if (path === '/finish') { current.inner.finish(); response.end('{}'); return; }
    response.setHeader('Content-Type', path === '/fixture.js' ? 'text/javascript; charset=utf-8' : path === '/style.css' ? 'text/css' : 'text/html');
    response.end(path === '/fixture.js' ? js : path === '/style.css' ? css : '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
  } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: String(error) })); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  const pdfFile = { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n%%EOF\n', 'latin1') };
  const pdfPath = '/mock/local/staged-report.pdf';
  const existingZip = new JSZip();
  existingZip.file('already-packed.txt', 'fixture ZIP');
  const zipFile = { name: 'existing.zip', mimeType: 'application/zip', buffer: await existingZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) };
  const zipPath = '/mock/local/staged-existing.zip';
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined), headless: true });
  for (const theme of ['light', 'dark']) for (const width of [1280, 390, 320]) {
    current = makeSession();
    const page = await browser.newPage({ viewport: { width, height: 760 }, hasTouch: width === 320, isMobile: width === 320, reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const requiresCtrl = theme === 'dark' || width <= 640;
    const sendKey = requiresCtrl ? 'Control+Enter' : 'Enter';
    const followUpKey = requiresCtrl ? 'Control+Alt+Enter' : 'Alt+Enter';
    await page.addInitScript(requiresCtrl => {
      localStorage.setItem('pi-locale', 'zh-CN');
      localStorage.setItem('pi-enter-send-mode', requiresCtrl ? 'ctrlEnter' : 'enter');
    }, requiresCtrl);
    await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
    await page.goto(base); await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    const editor = page.locator('textarea'), main = page.locator('.composer-send-button');
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
    const activityButton = page.locator('.activity-trigger'), popup = page.locator('.activity-panel');
    await activityButton.waitFor();
    const position = await page.addStyleTag({ content: 'main { padding-top: 460px !important }' });
    const rect = await activityButton.boundingBox();
    assert.ok(rect.y >= 0 && rect.y + rect.height <= 760);
    assert.ok(rect.x >= 0 && rect.x + rect.width <= width);
    for (let i = 0; i < 5; i++) {
      await page.mouse.click(rect.x + 6, rect.y + rect.height / 2);
      await popup.waitFor({ state: i % 2 ? 'hidden' : 'visible' });
      assert.deepEqual(await activityButton.boundingBox(), rect);
    }
    const tabs = popup.locator('.activity-tabs button');
    const measure = () => tabs.evaluateAll(buttons => buttons.map(button => {
      const { x, y, width, height } = button.getBoundingClientRect(); return [x, y, width, height];
    }));
    const initial = await measure();
    assert.equal(initial.length, 4);
    assert.ok(initial.every(([x, , w]) => x >= 0 && x + w <= width));
    await popup.screenshot({ path: `${dir}/${theme}-${width}-activity.png` });
    for (const index of [1, 2, 3, 2, 1, 0, 3, 0]) {
      await tabs.nth(index).click();
      assert.equal(await tabs.nth(index).getAttribute('aria-pressed'), 'true');
      assert.equal(await popup.locator('.activity-row').count(), [5, 2, 2, 1][index]);
      assert.deepEqual(await measure(), initial);
    }
    await popup.getByText('整理更新说明').click();
    await popup.getByText('切到该会话').click();
    assert.equal(await page.evaluate(() => window.openedActivity), 'other');
    await activityButton.click(); await popup.locator('.activity-row').first().click();
    await popup.getByText('42 / 56').waitFor();
    await popup.locator('.activity-stop').click(); await popup.getByText('取消').click();
    await popup.locator('.activity-stop').click(); await popup.locator('.activity-stop').click();
    await popup.getByText('起草重试请求').waitFor();
    await page.keyboard.press('Escape'); await popup.waitFor({state: 'hidden'});
    assert.deepEqual(await activityButton.boundingBox(), rect);
    await activityButton.click(); await popup.getByText('最近结束 1').click();
    assert.equal(await popup.locator('.activity-row').count(), 1);
    await editor.click(); await popup.waitFor({state: 'hidden'});
    await position.evaluate(el => el.remove());
    await main.getAttribute('data-action').then(action => assert.equal(action, 'stop'));
    assert.equal(await page.locator('[data-action="stop"]').count(), 1);
    assert.equal(await page.locator('.composer-stop-button,.composer-queue-button').count(), 0);
    if (theme === 'light' && width === 1280) {
      const before = await captureEditor(page);
      for (const [rule, reason] of [['outline: 3px solid gray', /inner focus rectangle/], ['resize: vertical', /resize grip/]]) {
        const bad = await page.addStyleTag({ content: `.chat-composer textarea:focus-visible { ${rule} !important }` });
        try { await assert.rejects(captureEditor(page), reason); }
        finally { await bad.evaluate(node => node.remove()); }
      }
      assert.deepEqual(await captureEditor(page), before);
    }
    await checkComposerGeometry(page, 'outbox');
    const rows = page.locator('.composer-outbox-row');
    const queueClick = () => main.click({ modifiers: ['Alt'] });
    const steer = async (action, text) => {
      const before = current.sent.length;
      const response = page.waitForResponse(r => r.url() === base + '/command' && r.request().postDataJSON()?.streamingBehavior === 'steer');
      await action();
      assert.equal((await response).status(), 200);
      assert.equal(current.sent.length, before + 1);
      assert.equal(current.sent.at(-1).behavior, 'steer');
      assert.ok(current.sent.at(-1).message.includes(text));
      assert.equal(await rows.count(), 0, 'steer must bypass the editable outbox');
      assert.equal(await editor.inputValue(), '');
      assert.equal(await main.getAttribute('data-action'), 'stop');
    };
    assert.equal(await editor.getAttribute('placeholder'), '向当前任务补充消息…');
    await editor.fill('点击补充给当前任务');
    assert.equal(await main.getAttribute('data-action'), 'steer');
    assert.equal(await main.getAttribute('aria-label'), '发送给当前任务');
    assert.ok((await main.getAttribute('title')).endsWith(`${requiresCtrl ? 'Ctrl/Cmd+Alt+Enter' : 'Alt+Enter'} 或 Alt+点击：完成后发送`));
    await steer(() => main.click(), '点击补充给当前任务');
    await editor.fill('用键盘补充给当前任务');
    await steer(() => editor.press(sendKey), '用键盘补充给当前任务');

    if (theme === 'light' && width === 1280) {
      // IME owns Enter until the composition is confirmed, including Alt+Enter.
      await editor.fill('中文输入');
      const start = await editor.evaluate(el => {
        const key = altKey => new KeyboardEvent('keydown', { key: 'Enter', altKey, bubbles: true, cancelable: true });
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        el.dispatchEvent(key(false)); el.dispatchEvent(key(true));
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        if (el.dispatchEvent(key(false))) throw new Error('Post-composition Enter must be consumed');
        return Date.now();
      });
      assert.equal(await editor.inputValue(), '中文输入');
      assert.equal(current.sent.length, 2);
      assert.equal(await rows.count(), 0);
      await page.waitForFunction(start => Date.now() - start > 100, start);
      await steer(() => editor.press(sendKey), '中文输入');

      await editor.fill('/rev');
      await page.getByText('Review changes', { exact: true }).waitFor();
      await editor.press(sendKey);
      assert.equal(await editor.inputValue(), '/review ');
      await steer(() => editor.press(sendKey), '/review');

      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==';
      const attach = async () => {
        await page.locator('input[type=file]').setInputFiles([
          { name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') },
          { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('attached notes') },
        ]);
        await page.locator('.chat-input-shell img').waitFor();
        await page.getByRole('button', { name: 'notes.txt', exact: true }).waitFor();
      };
      await attach();
      await steer(() => main.click(), 'attached notes');
      assert.deepEqual(current.sent.at(-1).images, [{ type: 'image', data: png, mimeType: 'image/png' }]);
      await attach();
      await queueClick(); await rows.waitFor();
      assert.equal(current.sent.at(-1).behavior, 'steer');
      await rows.getByRole('button', { name: '编辑待发送消息', exact: true }).click();
      await rows.waitFor({ state: 'hidden' });
      await page.locator('.chat-input-shell img').waitFor();
      await page.getByRole('button', { name: 'notes.txt', exact: true }).waitFor();
      await page.locator('.composer-clear-button').click();
    }
    let pdfUploads = 0;
    await page.route('**/api/chat-attachments/archive', async route => {
      const request = route.request();
      const headers = request.headers();
      const body = request.postDataBuffer();
      assert.equal(request.method(), 'POST');
      if (headers['content-type'] === 'application/octet-stream') {
        assert.equal(headers['x-pi-file-extension'], 'pdf');
        assert.deepEqual(body, pdfFile.buffer, 'the PDF must be uploaded byte-for-byte');
        pdfUploads++;
        await route.fulfill({ json: { path: pdfPath } });
        return;
      }
      assert.equal(headers['content-type'], 'application/zip');
      const zip = await JSZip.loadAsync(body);
      if (zip.file('already-packed.txt')) {
        assert.deepEqual(body, zipFile.buffer, 'the selected ZIP must be uploaded without repacking');
        await route.fulfill({ json: { path: zipPath } });
        return;
      }
      assert.equal(await zip.file('聊天记录.html').async('text'), 'fixture chat');
      await route.fulfill({ json: { path: '/mock/local/attachment.zip' } });
    });
    const dropRecord = () => editor.evaluate(node => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['fixture chat'], '聊天记录.html', {type: 'text/html'}));
      node.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    await dropRecord();
    const chip = page.locator('.composer-file-chip').filter({ hasText: '聊天记录.zip' });
    await chip.waitFor();
    assert.equal(await editor.inputValue(), '');
    await chip.locator('.composer-file-chip-remove').click();
    assert.equal(await chip.count(), 0);
    // Chromium must expose the real directory entry, not just a synthetic File.
    const folder = resolve(dir, '聊天记录');
    await mkdir(folder, { recursive: true });
    await writeFile(resolve(folder, '聊天记录.html'), 'fixture chat');
    const cdp = await page.context().newCDPSession(page);
    const box = await editor.boundingBox();
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', { type, x: box.x + 5, y: box.y + 5,
        data: { items: [], files: [folder], dragOperationsMask: 1 } });
    }
    await cdp.detach();
    await chip.waitFor();
    await steer(() => main.click(), '/mock/local/attachment.zip');
    assert.ok(!current.sent.at(-1).message.includes('@聊天记录'));

    const chooseFile = async file => {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.locator('.composer-attach-button').click(),
      ]);
      await chooser.setFiles(file);
    };
    const transferPdf = type => editor.evaluate((node, { type, name, mimeType, bytes }) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(bytes)], name, { type: mimeType }));
      const options = { bubbles: true, cancelable: true };
      if (type === 'drop') {
        node.dispatchEvent(new DragEvent('drop', { ...options, dataTransfer: data }));
      } else {
        data.setData('text/plain', `/fixture/${name}`);
        const event = new ClipboardEvent('paste', { ...options, clipboardData: data });
        node.dispatchEvent(event);
        return event.defaultPrevented;
      }
    }, { type, name: pdfFile.name, mimeType: pdfFile.mimeType, bytes: [...pdfFile.buffer] });
    for (const source of ['drop', 'picker', 'paste']) {
      const before = pdfUploads;
      if (source === 'picker') await chooseFile(pdfFile);
      else if (source === 'drop') await transferPdf('drop');
      else assert.equal(await transferPdf('paste'), true, 'PDF paste must consume the clipboard file, not its fallback text');
      await page.getByRole('button', { name: pdfFile.name, exact: true }).waitFor();
      assert.equal(pdfUploads, before + 1, `PDF ${source} must trigger one upload`);
      assert.equal(await editor.inputValue(), '');
      await steer(() => main.click(), pdfPath);
      assert.ok(!current.sent.at(-1).message.includes('%PDF-1.4'), 'the message must carry the PDF path, not its contents');
    }
    await chooseFile(zipFile);
    await page.getByRole('button', { name: zipFile.name, exact: true }).waitFor();
    assert.equal(await editor.inputValue(), '');
    await steer(() => main.click(), zipPath);

    const sentBeforeQueue = current.sent.length;
    await editor.fill('做完之后再检查一下测试');
    await editor.press(followUpKey);
    await rows.waitFor(); assert.equal(await editor.inputValue(), '');
    assert.equal(await main.getAttribute('data-action'), 'stop');
    assert.equal(current.sent.length, sentBeforeQueue);
    // Editing must merge into a draft already in progress.
    await editor.fill('已经在写的新草稿');
    await page.getByRole('button', { name: '编辑待发送消息', exact: true }).click();
    await rows.waitFor({ state: 'hidden' });
    assert.match(await editor.inputValue(), /做完之后再检查一下测试/); assert.match(await editor.inputValue(), /已经在写的新草稿/);
    await queueClick(); await rows.waitFor();
    await editor.fill('这是第二条补充消息'); await queueClick();
    await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 2);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-composer')).backgroundColor === getComputedStyle(document.querySelector('.composer-outbox')).backgroundColor);
    // Persist server-owned pending entries over a page reload.
    await page.reload(); await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 2);
    const layout = await page.locator('.composer-outbox').evaluate(el => {
      const r = el.getBoundingClientRect(), card = el.nextElementSibling.getBoundingClientRect();
      return { left: r.left, right: r.right, bottom: r.bottom, cardTop: card.top, viewport: innerWidth };
    });
    assert.ok(layout.left >= 0 && layout.right <= layout.viewport, JSON.stringify(layout));
    assert.ok(layout.bottom - layout.cardTop >= 10 && layout.bottom - layout.cardTop <= 14, 'outbox must dock to the card');
    await page.screenshot({ path: `${dir}/${theme}-${width}.png` });
    await page.locator('.chat-input-shell').screenshot({ path: `${dir}/${theme}-${width}-composer.png` });
    await rows.last().getByRole('button', { name: '删除待发送消息', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.composer-outbox-row').length === 1);
    await page.getByRole('button', { name: '立即发送', exact: true }).click();
    await rows.waitFor({ state: 'hidden' });
    assert.equal(current.sent.length, sentBeforeQueue + 1); assert.equal(current.sent.at(-1).behavior, 'steer');
    // Stop must leave pending messages in place, with no automatic restart.
    await editor.fill('停止后保留这条消息'); await queueClick(); await rows.waitFor();
    await main.click(); await page.waitForFunction(() => document.querySelector('.composer-send-button').dataset.action === 'send');
    assert.equal(await rows.count(), 1); assert.equal(current.sent.length, sentBeforeQueue + 1);
    // Sending the preserved item while idle starts it rather than stranding it.
    await page.getByRole('button', { name: '立即发送', exact: true }).click(); await rows.waitFor({ state: 'hidden' });
    assert.equal(current.sent.length, sentBeforeQueue + 2);
    // An explicit follow-up starts once the running task settles.
    await editor.fill('自动继续处理'); await queueClick(); await rows.waitFor();
    await page.evaluate(() => window.__fixture.finish()); await rows.waitFor({ state: 'hidden' });
    assert.equal(current.sent.length, sentBeforeQueue + 3); assert.equal(current.sent.at(-1).behavior, 'followUp');
    // Reproduce the reported race: background delivery claims a row after the
    // user clicks it, but before that action reaches the server.
    for (const action of ['send', 'edit', 'delete']) {
      await editor.fill('竞态测试 ' + action); await queueClick(); await rows.waitFor();
      const before = current.sent.length;
      const actionType = action === 'send' ? 'send_composer_message' : 'take_composer_message';
      await page.route(base + '/command', async route => {
        if (route.request().postDataJSON().type === actionType) {
          current.inner.finish();
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await route.continue();
      });
      const response = page.waitForResponse(response => response.url() === base + '/command' && response.request().postDataJSON()?.type === actionType);
      const label = action === 'send' ? '立即发送' : action === 'edit' ? '编辑待发送消息' : '删除待发送消息';
      await rows.getByRole('button', { name: label, exact: true }).click();
      const result = await response;
      assert.equal(result.status(), 200);
      assert.equal((await result.json()).data.item, null);
      await rows.waitFor({ state: 'hidden' });
      assert.equal(current.sent.length, before + 1, 'stale click must not duplicate delivery');
      assert.equal(await editor.inputValue(), '', 'stale edit must not restore already-sent text');
      await page.unroute(base + '/command');
    }
    assert.deepEqual(errors, []);
    await page.close(); current.inner.finish(); current.wrapper.destroy();
    console.log(`${theme} ${width}: one action, default steer, Alt follow-up, PDF intake, ZIP intake, edit/delete, reload, stop, automatic delivery and concentric geometry passed`);
  }
} finally {
  if (browser) await browser.close();
  current?.inner.finish(); current?.wrapper.destroy();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
