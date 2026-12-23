import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { useProjectRowDrag } = await jiti.import("./RemoteWorkspaceProjectDrag.tsx");

function createFakeRow(root, band, tree, { top = 0, height = 40, failCapture = false } = {}) {
  let captured = null;
  const row = {
    isConnected: true,
    dataset: { projectDragRoot: root, projectDragBand: band },
    setPointerCapture(id) {
      if (failCapture) throw new Error("InvalidPointerId");
      captured = id;
    },
    hasPointerCapture(id) { return captured === id; },
    releasePointerCapture(id) { if (captured === id) captured = null; },
    getBoundingClientRect() { return { top, height }; },
    closest(selector) {
      if (selector === "[data-project-drag-root]") return row;
      if (selector === ".sidebar-project-tree") return tree;
      return null;
    },
    get capturedPointerId() { return captured; },
  };
  return row;
}

function createDragHarness(move) {
  let factory;
  function Probe() {
    factory = useProjectRowDrag(move);
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  return factory;
}

function installFakeDom(t, elementAtPoint) {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalElement = globalThis.Element;
  const docTarget = new EventTarget();
  const winTarget = new EventTarget();
  const timers = new Map();
  let nextTimerId = 1;

  class FakeElement {
    constructor(selectorMatch) { this.selectorMatch = selectorMatch; }
    closest(selector) { return selector === this.selectorMatch ? this : null; }
  }

  globalThis.Element = FakeElement;
  globalThis.document = {
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
    elementFromPoint: (x, y) => elementAtPoint(x, y),
  };
  globalThis.window = {
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    setTimeout(fn) {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };

  t.after(() => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.Element = originalElement;
  });

  return {
    FakeElement,
    flushTimers() {
      for (const [id, fn] of [...timers.entries()]) {
        timers.delete(id);
        fn();
      }
    },
    dispatchDoc(type, props = {}) {
      const event = new Event(type);
      Object.assign(event, props);
      docTarget.dispatchEvent(event);
    },
    dispatchWin(type) {
      winTarget.dispatchEvent(new Event(type));
    },
  };
}

test("useProjectRowDrag arms after long press, computes before/after drop position, and respects drag bands", (t) => {
  const tree = { id: "tree-1" };
  const rowA = createFakeRow("/a", "default", tree, { top: 0, height: 40 });
  const rowB = createFakeRow("/b", "default", tree, { top: 40, height: 40 });
  const rowPinned = createFakeRow("/p", "pinned", tree, { top: 80, height: 40 });
  let hovered = null;
  const dom = installFakeDom(t, () => hovered);
  const moves = [];
  const propsFor = createDragHarness((root, anchor, position) => moves.push({ root, anchor, position }));

  const aProps = propsFor("/a", false);
  assert.equal(aProps["data-project-drag-root"], "/a");
  assert.equal(aProps["data-project-drag-band"], "default");
  assert.equal(propsFor("/p", true)["data-project-drag-band"], "pinned");

  aProps.onPointerDown({
    button: 0,
    isPrimary: true,
    pointerId: 7,
    pointerType: "mouse",
    clientX: 10,
    clientY: 10,
    target: new dom.FakeElement(".sidebar-project-tree-row-main"),
    currentTarget: rowA,
  });

  // Before arming, pointer has not been captured yet.
  assert.equal(rowA.dataset.projectDragging, undefined);
  dom.flushTimers();
  assert.equal(rowA.dataset.projectDragging, "true");
  assert.equal(rowA.capturedPointerId, 7);

  // Hovering a pinned row from a default-band drag is ignored.
  hovered = rowPinned;
  dom.dispatchDoc("pointermove", { pointerId: 7, clientX: 10, clientY: 90 });
  assert.equal(rowPinned.dataset.projectDropAt, undefined);

  // Hovering lower half of rowB marks "after" and commits move on pointerup.
  hovered = rowB;
  dom.dispatchDoc("pointermove", { pointerId: 7, clientX: 10, clientY: 70 });
  assert.equal(rowB.dataset.projectDropAt, "after");

  dom.dispatchDoc("pointerup", { pointerId: 7 });
  assert.deepEqual(moves, [{ root: "/a", anchor: "/b", position: "after" }]);
  assert.equal(rowA.dataset.projectDragging, undefined);
  assert.equal(rowB.dataset.projectDropAt, undefined);
  assert.equal(rowA.capturedPointerId, null);

  // Synthetic click immediately following an armed drag is suppressed.
  let prevented = false;
  let stopped = false;
  aProps.onClickCapture({
    detail: 1,
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
});

test("useProjectRowDrag aborts cleanly on setPointerCapture failure, early movement, or window blur", (t) => {
  const tree = { id: "tree-1" };
  const dom = installFakeDom(t, () => null);
  const moves = [];
  const propsFor = createDragHarness((root, anchor, position) => moves.push({ root, anchor, position }));
  const aProps = propsFor("/a", false);

  // setPointerCapture throwing cleans up without leaving dragging state.
  const failingRow = createFakeRow("/a", "default", tree, { failCapture: true });
  aProps.onPointerDown({
    button: 0,
    isPrimary: true,
    pointerId: 3,
    pointerType: "mouse",
    clientX: 0,
    clientY: 0,
    target: new dom.FakeElement(".sidebar-project-tree-row-main"),
    currentTarget: failingRow,
  });
  assert.doesNotThrow(() => dom.flushTimers());
  assert.equal(failingRow.dataset.projectDragging, undefined);

  // Moving >= 9px before the hold timer cancels the drag.
  const normalRow = createFakeRow("/a", "default", tree);
  aProps.onPointerDown({
    button: 0,
    isPrimary: true,
    pointerId: 4,
    pointerType: "mouse",
    clientX: 0,
    clientY: 0,
    target: new dom.FakeElement(".sidebar-project-tree-row-main"),
    currentTarget: normalRow,
  });
  dom.dispatchDoc("pointermove", { pointerId: 4, clientX: 0, clientY: 12 });
  dom.flushTimers();
  assert.equal(normalRow.dataset.projectDragging, undefined);

  // Window blur cancels an armed drag and releases pointer capture.
  aProps.onPointerDown({
    button: 0,
    isPrimary: true,
    pointerId: 5,
    pointerType: "mouse",
    clientX: 0,
    clientY: 0,
    target: new dom.FakeElement(".sidebar-project-tree-row-main"),
    currentTarget: normalRow,
  });
  dom.flushTimers();
  assert.equal(normalRow.dataset.projectDragging, "true");
  assert.equal(normalRow.capturedPointerId, 5);
  dom.dispatchWin("blur");
  assert.equal(normalRow.dataset.projectDragging, undefined);
  assert.equal(normalRow.capturedPointerId, null);
  assert.deepEqual(moves, []);
});
