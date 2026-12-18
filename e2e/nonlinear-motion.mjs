// No Next build or application session required: verify the shipped CSS cascade
// and exact animation progress in a headless browser, not by waiting on a timer.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const styles = await Promise.all(["globals", "settings", "native-theme"].map(async (name) => (
  await readFile(new URL(`../app/${name}.css`, import.meta.url), "utf8")
).replace(/^@import[^;]*;/gm, "")));
const browser = await chromium.launch({
  channel: process.env.E2E_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "no-preference" });
  await page.route("**/*", (route) => route.abort());
  await page.setContent(`
    <html class="native-desktop"><body>
      <div class="sidebar-container sidebar-closed"></div>
      <div class="right-panel-container right-panel-closed"></div>
      <span class="sidebar-project-context-menu-branch-spinner atelier-icon"></span>
      <span class="session-running-spinner"></span>
      <span class="atelier-rotor"></span>
      <span class="atelier-icon" data-mark="spinner"></span>
      <span class="file-tree-spinner"></span>
      <span class="file-viewer-spinner"></span>
      <div class="scheduled-run--running"><span class="scheduled-run-dot"></span></div>
      <div class="settings-dialog-surface"></div>
      <div class="file-tab-bar"></div>
      <button class="cloud-delivery-file"></button>
      <div class="native-update-reminder"></div>
      <div class="config-button-primary is-success"></div>
      <div class="session-tree-scroll" style="overflow:auto;height:90px;width:250px"><div style="height:1000px"></div></div>
    </body></html>`);
  for (const content of styles) await page.addStyleTag({ content });
  const spinners = ".sidebar-project-context-menu-branch-spinner, .session-running-spinner, .atelier-rotor, .atelier-icon[data-mark=spinner], .file-tree-spinner, .file-viewer-spinner";
  const expectedCurve = "cubic-bezier(0.4, 0.32, 0.6, 0.68)";
  const measured = await page.locator(spinners).evaluateAll(async (elements) => {
    const animations = elements.map((element) => element.getAnimations()[0]);
    for (const animation of animations) animation.pause();
    await Promise.all(animations.map((animation) => animation.ready));
    return elements.map((element, index) => {
      const animation = animations[index];
      const style = getComputedStyle(element);
      const duration = animation.effect.getTiming().duration;
      animation.currentTime = duration / 4;
      const matrix = new DOMMatrixReadOnly(style.transform);
      return { duration, curve: style.animationTimingFunction, angle: Math.atan2(matrix.b, matrix.a) * 180 / Math.PI };
    });
  });
  assert.deepEqual(measured.map(({ duration }) => duration), [800, 900, 1400, 900, 800, 800], "keep existing periods");
  for (const { angle, curve } of measured) {
    assert.equal(curve, expectedCurve);
    assert.ok(angle > 70 && angle < 89, `quarter-time should still be recognizably a spin, but not 90°: ${angle}`);
  }
  const scrollFade = await page.locator(".session-tree-scroll").evaluate(async (element) => {
    const paint = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const startFractions = [];
    for (const top of [0, 5, 20]) {
      element.scrollTop = top;
      await paint();
      startFractions.push(parseFloat(getComputedStyle(element).getPropertyValue("--scroll-fade-start")));
    }
    return { curve: getComputedStyle(element).animationTimingFunction, startFractions };
  });
  assert.equal(scrollFade.curve, expectedCurve);
  const [start, quarter, end] = scrollFade.startFractions;
  assert.equal(start, 0);
  assert.ok(quarter > 3 && quarter < 4.9, `fade progress should ease within its original range: ${quarter}`);
  assert.equal(end, 20);
  assert.equal(await page.locator(".settings-dialog-surface").evaluate((el) => getComputedStyle(el).animationName), "native-modal-in");

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const panel = page.locator(".right-panel-container");
    const motion = (el) => {
      const { transitionDuration, transitionDelay, transitionTimingFunction, visibility } = getComputedStyle(el);
      return { transitionDuration, transitionDelay, transitionTimingFunction, visibility };
    };
    const standard = await panel.evaluate(motion);
    const cloud = await page.locator(".cloud-delivery-file").evaluate(motion);
    assert.equal(cloud.transitionDuration, "0.12s");
    assert.match(cloud.transitionTimingFunction, /cubic-bezier/);
    const tabScroll = () => page.locator(".file-tab-bar").evaluate((el) => getComputedStyle(el).scrollBehavior);
    assert.equal(await tabScroll(), "smooth");
    assert.match(standard.transitionTimingFunction, /cubic-bezier/);
    assert.match(standard.transitionDuration, width === 390 ? /^0\.25s/ : /^0\.18s/);
    if (width === 390) assert.equal(standard.transitionDelay, "0s, 0.25s");
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await tabScroll(), "auto");
    for (const target of [".sidebar-container", ".cloud-delivery-file"]) {
      const style = await page.locator(target).evaluate(motion);
      assert.ok(style.transitionDuration.split(", ").every((value) => value === "0s"), target);
    }
    const reduced = await panel.evaluate(motion);
    assert.ok(reduced.transitionDuration.split(", ").every((value) => value === "0s"));
    assert.ok(reduced.transitionDelay.split(", ").every((value) => value === "0s"));
    if (width === 390) assert.equal(reduced.visibility, "hidden");
    const activeLoops = await page.locator(`${spinners}, .scheduled-run-dot, .session-tree-scroll, .native-update-reminder, .config-button-primary`).evaluateAll((elements) => (
      elements.filter((element) => element.getAnimations().length > 0).map((element) => element.className)
    ));
    assert.deepEqual(activeLoops, []);
    assert.equal(await page.locator(".settings-dialog-surface").evaluate((el) => getComputedStyle(el).animationName), "none");
  }
  console.log("PASS: 6 spinner curves/periods, scroll fade, tabs, desktop/narrow shell, cloud delivery and reduced motion");
} finally {
  await browser.close();
}
