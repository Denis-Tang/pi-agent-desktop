import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "./__fixtures__/react-hook-shim.mjs";

const shim = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const { useProjectDragOrder } = await createJiti(import.meta.url, { alias: { react: shim } }).import("./useProjectDragOrder.ts");

class TestPointer extends Event {
  constructor(type, clientY, pointerId = 1) {
    super(type, { cancelable: true });
    Object.assign(this, { pointerId, clientY });
  }
}

class TestElement {
  isConnected = true;
  captured = null;
  constructor(matches = false) { this.matches = matches; }
  closest() { return this.matches ? this : null; }
  setPointerCapture(id) { this.captured = id; }
  hasPointerCapture(id) { return this.captured === id; }
  releasePointerCapture() { this.captured = null; }
}

function setup(t) {
  const window = new EventTarget();
  const frames = new Map();
  let frame = 0;
  const env = {
    window, Element: TestElement, PointerEvent: TestPointer,
    requestAnimationFrame: (cb) => { frames.set(++frame, cb); return frame; },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, env);
  const container = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 120, height: 120 }),
    querySelectorAll: () => rows,
  };
  const rows = [["/pin", "pinned", 10], ["/a", "other", 40], ["/b", "other", 80], ["/c", "other", 140]]
    .map(([key, band, top]) => ({
      dataset: { projectDragRow: key, projectBand: band },
      getBoundingClientRect: () => ({ top: top - container.scrollTop, height: 20 }),
    }));
  const reorders = [];
  const starts = [];
  const hook = renderHook(useProjectDragOrder, {
    enabled: true, containerRef: { current: container }, pinnedKeys: ["/pin"], unpinnedKeys: ["/a", "/b", "/c"],
    onReorder: (...args) => reorders.push(args), onDragStart: () => starts.push(true),
  });
  t.after(() => {
    hook.unmount();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const start = (overrides) => hook.result.startPointerDrag({
    button: 0, isPrimary: true, pointerId: 1, pointerType: "mouse", clientY: 50, target: new TestElement(), ...overrides,
  }, "/a", "other");
  const dispatch = (event) => { window.dispatchEvent(event); hook.flush(); };
  return { hook, container, reorders, starts, start, dispatch, frames };
}

test("drag activates at 5px, uses same-band header midpoints and consumes its click once", (t) => {
  const { hook, start, starts, dispatch, reorders } = setup(t);
  start({ button: 2 });
  dispatch(new TestPointer("pointermove", 90));
  start({ target: new TestElement(true) });
  dispatch(new TestPointer("pointermove", 90));
  assert.equal(hook.result.dragState, null);
  start();
  dispatch(new TestPointer("pointermove", 54));
  dispatch(new TestPointer("pointermove", 110, 2));
  assert.equal(hook.result.dragState, null);
  dispatch(new TestPointer("pointermove", 55));
  assert.deepEqual(starts, [true]);
  dispatch(new TestPointer("pointermove", 12));
  assert.deepEqual(hook.result.dragState, { draggedKey: "/a", band: "other", targetKey: "/b", position: "before" });
  dispatch(new TestPointer("pointerup", 101));
  assert.deepEqual(reorders, [["other", "/a", "/b", "after"]]);
  assert.equal(hook.result.dragState, null);
  assert.equal(hook.result.consumeSuppressedClick(), true);
  assert.equal(hook.result.consumeSuppressedClick(), false);
});

test("edge scrolling updates the drop and Escape or pointercancel clears it without committing", (t) => {
  const { hook, start, dispatch, reorders, container, frames } = setup(t);
  start();
  dispatch(new TestPointer("pointermove", 118));
  const [id, tick] = frames.entries().next().value;
  frames.delete(id);
  tick(16);
  hook.flush();
  assert.ok(container.scrollTop > 0);
  assert.equal(hook.result.dragState.targetKey, "/c");
  const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  dispatch(escape);
  assert.ok(escape.defaultPrevented);
  assert.equal(hook.result.dragState, null);
  assert.equal(frames.size, 0);

  start();
  dispatch(new TestPointer("pointermove", 112));
  dispatch(new TestPointer("pointercancel", 112));
  dispatch(new TestPointer("pointerup", 115));
  assert.deepEqual(reorders, []);
  assert.equal(hook.result.dragState, null);
  assert.equal(frames.size, 0);
});

test("suppressed click expires after the current tick so later clicks are never swallowed", async (t) => {
  const { hook, start, dispatch } = setup(t);
  start();
  dispatch(new TestPointer("pointermove", 95));
  dispatch(new TestPointer("pointerup", 95));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(hook.result.consumeSuppressedClick(), false);
});
