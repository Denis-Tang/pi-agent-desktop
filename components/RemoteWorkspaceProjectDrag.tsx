import { useEffect, useRef, type HTMLAttributes } from "react";
import type { ProjectMovePosition } from "@/lib/session-ui-state-shared";

type RowProps = HTMLAttributes<HTMLDivElement> & { "data-project-drag-root": string; "data-project-drag-band": string };

/** Move keys in the persistent project order, never React's DOM nodes. */
export function useProjectRowDrag(move: (root: string, anchor: string, position: ProjectMovePosition) => void) {
  const active = useRef<(() => void) | null>(null);
  const suppress = useRef<{ root: string; until: number } | null>(null);
  useEffect(() => () => active.current?.(), []);

  return (root: string, pinned: boolean): RowProps => ({
    "data-project-drag-root": root,
    "data-project-drag-band": pinned ? "pinned" : "default",
    onClickCapture(event) {
      if (event.detail && suppress.current?.root === root && performance.now() < suppress.current.until) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onPointerDown(event) {
      if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)
        || !event.target.closest(".sidebar-project-tree-row-main")) return;
      active.current?.();
      suppress.current = null;
      const row = event.currentTarget;
      const tree = row.closest(".sidebar-project-tree");
      const { pointerId, pointerType, clientX, clientY } = event;
      let armed = false;
      let target: HTMLElement | null = null;
      let position: ProjectMovePosition = "before";
      const timer = window.setTimeout(() => {
        if (!row.isConnected) { cleanup(); return; }
        try {
          row.setPointerCapture(pointerId);
        } catch {
          cleanup();
          return;
        }
        armed = true;
        row.dataset.projectDragging = "true";
      }, 370);
      function cleanup() {
        window.clearTimeout(timer);
        delete row.dataset.projectDragging;
        if (target) delete target.dataset.projectDropAt;
        try {
          if (row.hasPointerCapture?.(pointerId)) row.releasePointerCapture(pointerId);
        } catch {
          // Ignore when the pointer already ended or the node detached.
        }
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onEnd);
        document.removeEventListener("pointercancel", onEnd);
        document.removeEventListener("touchmove", preventScroll);
        window.removeEventListener("blur", cleanup);
        active.current = null;
      }
      // A quick vertical touch still scrolls the tree. Prevent the browser's
      // pan only once a long press has armed this row for reordering.
      function preventScroll(touch: TouchEvent) {
        if (armed && touch.cancelable) touch.preventDefault();
      }
      function onMove(pointer: PointerEvent) {
        if (pointer.pointerId !== pointerId) return;
        if (!armed) {
          if (Math.hypot(pointer.clientX - clientX, pointer.clientY - clientY) >= 9) cleanup();
          return;
        }
        const over = document.elementFromPoint(pointer.clientX, pointer.clientY)?.closest<HTMLElement>("[data-project-drag-root]");
        if (target) delete target.dataset.projectDropAt;
        target = over && over !== row && over.closest(".sidebar-project-tree") === tree
          && over.dataset.projectDragBand === row.dataset.projectDragBand ? over : null;
        if (target) {
          const rect = target.getBoundingClientRect();
          position = pointer.clientY > rect.top + rect.height / 2 ? "after" : "before";
          target.dataset.projectDropAt = position;
        }
      }
      function onEnd(pointer: PointerEvent) {
        if (pointer.pointerId !== pointerId) return;
        if (armed) suppress.current = { root, until: performance.now() + 200 };
        const anchor = pointer.type === "pointerup" && target?.isConnected ? target.dataset.projectDragRoot : undefined;
        cleanup();
        if (anchor) move(root, anchor, position);
      }
      active.current = cleanup;
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onEnd);
      document.addEventListener("pointercancel", onEnd);
      window.addEventListener("blur", cleanup);
      if (pointerType === "touch") document.addEventListener("touchmove", preventScroll, { passive: false });
    },
  });
}
