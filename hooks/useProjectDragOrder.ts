"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export type ProjectDragBand = "pinned" | "other";
type DropPosition = "before" | "after";
type Reorder = (band: ProjectDragBand, draggedKey: string, targetKey: string, position: DropPosition) => void;

interface DragState {
  draggedKey: string;
  band: ProjectDragBand;
  targetKey: string | null;
  position: DropPosition;
}

const DRAG_THRESHOLD_PX = 5;
const SCROLL_EDGE_PX = 36;
const MAX_SCROLL_PX_PER_MS = 0.85;

function findDrop(container: HTMLElement, drag: DragState, y: number): Pick<DragState, "targetKey" | "position"> {
  let targetKey: string | null = null;
  let targetMidpoint = 0;
  let distance = Infinity;
  for (const row of container.querySelectorAll<HTMLElement>("[data-project-drag-row]")) {
    const key = row.dataset.projectDragRow;
    if (!key || key === drag.draggedKey || row.dataset.projectBand !== drag.band) continue;
    const rect = row.getBoundingClientRect();
    const midpoint = rect.top + rect.height / 2;
    const nextDistance = Math.abs(y - midpoint);
    if (nextDistance < distance) {
      targetKey = key;
      targetMidpoint = midpoint;
      distance = nextDistance;
    }
  }
  return { targetKey, position: y < targetMidpoint ? "before" : "after" };
}

export function useProjectDragOrder({ enabled, containerRef, pinnedKeys, unpinnedKeys, onReorder, onDragStart }: {
  enabled: boolean;
  containerRef: RefObject<HTMLElement | null>;
  pinnedKeys: readonly string[];
  unpinnedKeys: readonly string[];
  onReorder: Reorder;
  onDragStart?: () => void;
}) {
  const [dragState, setDragState] = useState<DragState | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const callbacks = useRef({ onReorder, onDragStart });
  useEffect(() => { callbacks.current = { onReorder, onDragStart }; }, [onReorder, onDragStart]);
  useEffect(() => () => {
    cancelRef.current?.();
    if (suppressTimerRef.current !== null) clearTimeout(suppressTimerRef.current);
  }, []);
  useEffect(() => { if (!enabled) cancelRef.current?.(); }, [enabled]);

  const clearSuppressedClick = useCallback(() => {
    suppressClickRef.current = false;
    if (suppressTimerRef.current !== null) {
      clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
  }, []);

  const consumeSuppressedClick = useCallback(() => {
    const suppressed = suppressClickRef.current;
    clearSuppressedClick();
    return suppressed;
  }, [clearSuppressedClick]);

  const startPointerDrag = (event: ReactPointerEvent<HTMLElement>, projectKey: string, band: ProjectDragBand) => {
    if (!enabled || event.button !== 0 || !event.isPrimary || cancelRef.current) return;
    clearSuppressedClick();
    if (!(event.target instanceof Element) || event.target.closest("[data-no-drag], .sidebar-project-tree-row-actions")) return;
    // Keep vertical scrolling available over the text of touch rows.
    if (event.pointerType === "touch" && !event.target.closest(".sidebar-project-tree-folder")) return;
    const keys = band === "pinned" ? pinnedKeys : unpinnedKeys;
    const container = containerRef.current;
    if (!container || keys.length < 2 || !keys.includes(projectKey)) return;

    const { pointerId, clientY: startY, target } = event;
    const captureTarget = event.currentTarget instanceof Element ? event.currentTarget : target;
    let y = startY;
    let drag: DragState | null = null;
    let frame = 0;
    let lastFrame = 0;

    const updateDrop = () => {
      if (!drag) return;
      const drop = findDrop(container, drag, y);
      if (drag.targetKey !== drop.targetKey || drag.position !== drop.position) {
        drag = { ...drag, ...drop };
        setDragState(drag);
      }
    };

    const scroll = (time: number) => {
      const elapsed = lastFrame ? Math.min(32, time - lastFrame) : 16;
      lastFrame = time;
      const rect = container.getBoundingClientRect();
      const edge = Math.min(SCROLL_EDGE_PX, rect.height / 2);
      const velocity = edge > 0
        ? Math.min(1, Math.max(0, (y - rect.bottom + edge) / edge))
          - Math.min(1, Math.max(0, (rect.top + edge - y) / edge))
        : 0;
      if (velocity) {
        const before = container.scrollTop;
        container.scrollTop += Math.sign(velocity) * Math.max(1, Math.abs(velocity) * elapsed * MAX_SCROLL_PX_PER_MS);
        if (container.scrollTop !== before) updateDrop();
      }
      frame = requestAnimationFrame(scroll);
    };

    const finish = (commit = false) => {
      cancelRef.current = null;
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("lostpointercapture", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", keydown, true);
      try {
        if (captureTarget.hasPointerCapture(pointerId)) captureTarget.releasePointerCapture(pointerId);
      } catch {
        // Synthetic or detached pointer targets may not hold capture.
      }
      if (!drag) return;
      suppressClickRef.current = true;
      suppressTimerRef.current = setTimeout(() => {
        suppressClickRef.current = false;
        suppressTimerRef.current = null;
      }, 0);
      setDragState(null);
      if (commit && drag.targetKey) callbacks.current.onReorder(band, projectKey, drag.targetKey, drag.position);
    };

    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      y = pointer.clientY;
      if (!drag && Math.abs(y - startY) >= DRAG_THRESHOLD_PX) {
        if (captureTarget.isConnected) {
          try { captureTarget.setPointerCapture(pointerId); } catch { /* ignore */ }
        }
        const initial: DragState = { draggedKey: projectKey, band, targetKey: null, position: "before" };
        drag = { ...initial, ...findDrop(container, initial, y) };
        setDragState(drag);
        callbacks.current.onDragStart?.();
        frame = requestAnimationFrame(scroll);
      }
      if (drag) {
        pointer.preventDefault();
        updateDrop();
      }
    };
    const up = (pointer: PointerEvent) => {
      if (pointer.pointerId !== pointerId) return;
      y = pointer.clientY;
      updateDrop();
      finish(true);
    };
    const cancel = (pointer?: Event) => {
      if (pointer instanceof PointerEvent && pointer.pointerId !== pointerId) return;
      finish();
    };
    const keydown = (key: KeyboardEvent) => {
      if (key.key !== "Escape") return;
      if (drag) {
        key.preventDefault();
        key.stopImmediatePropagation();
      }
      finish();
    };

    cancelRef.current = cancel;
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("lostpointercapture", cancel);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", keydown, true);
  };

  return { dragState, startPointerDrag, consumeSuppressedClick };
}
