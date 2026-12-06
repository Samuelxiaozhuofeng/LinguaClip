// 看图学词探索/改框自由缩放与平移交互 hook（滚轮/触控板捏合、触摸双指捏合、拖拽平移、双击还原）。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  IDENTITY_VIEW,
  MAX_FREE_ZOOM,
  MIN_FREE_ZOOM,
  panView,
  wheelDeltaToScale,
  zoomAtPoint,
  type ViewTransform,
} from '../utils/picture/zoom';

export interface UsePictureZoomParams {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  lockedRef?: React.RefObject<boolean>;
  resetKey?: string | null;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function usePictureZoom({ viewportRef, enabled, lockedRef, resetKey }: UsePictureZoomParams) {
  const [view, setView] = useState<ViewTransform>(IDENTITY_VIEW);
  const [gestureActive, setGestureActive] = useState(false);
  const viewRef = useRef(view);
  viewRef.current = view;

  const panMovedRef = useRef(false);
  const clearPanRafRef = useRef<number>(0);
  const touchPtsRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ dist: number; cx: number; cy: number } | null>(null);
  const cleanupsRef = useRef<Set<() => void>>(new Set());

  const cleanupGestures = useCallback(() => {
    for (const fn of [...cleanupsRef.current]) fn();
    cleanupsRef.current.clear();
    touchPtsRef.current.clear();
    pinchRef.current = null;
    setGestureActive(false);
  }, []);

  const trackCleanup = useCallback((fn: () => void) => {
    cleanupsRef.current.add(fn);
    return () => {
      if (cleanupsRef.current.delete(fn)) fn();
    };
  }, []);

  const reset = useCallback(() => {
    cleanupGestures();
    panMovedRef.current = false;
    setView(IDENTITY_VIEW);
  }, [cleanupGestures]);

  useEffect(() => {
    if (!enabled) reset();
  }, [enabled, reset]);

  useEffect(() => {
    reset();
  }, [resetKey, reset]);

  useEffect(() => () => {
    if (clearPanRafRef.current) cancelAnimationFrame(clearPanRafRef.current);
    cleanupGestures();
  }, [cleanupGestures]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!enabled || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (lockedRef?.current) {
        e.preventDefault();
        return;
      }
      const cur = viewRef.current;
      const zoomGesture = e.ctrlKey || e.metaKey; // trackpad pinch arrives as ctrl+wheel; ⌘/Ctrl + wheel zooms too
      const rect = el.getBoundingClientRect();
      if (!zoomGesture) {
        // Plain wheel / two-finger scroll: scroll the page at 1×, pan the picture once zoomed in.
        if (cur.scale <= 1.001) return;
        e.preventDefault();
        if (rect.width > 0 && rect.height > 0) setView(panView(cur, -e.deltaX, -e.deltaY, rect));
        return;
      }
      const nextScale = wheelDeltaToScale(cur.scale, e.deltaY, true);
      e.preventDefault();
      if (rect.width <= 0 || rect.height <= 0) return;
      const vx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      const vy = clamp((e.clientY - rect.top) / rect.height, 0, 1);
      setView(zoomAtPoint(cur, nextScale, vx, vy));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [viewportRef, enabled, lockedRef, resetKey]);

  const scheduleClearPanMoved = useCallback(() => {
    if (clearPanRafRef.current) cancelAnimationFrame(clearPanRafRef.current);
    clearPanRafRef.current = requestAnimationFrame(() => {
      panMovedRef.current = false;
      clearPanRafRef.current = 0;
    });
  }, []);

  const handlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!enabled || lockedRef?.current) return;
    panMovedRef.current = false;

    if (e.pointerType === 'touch') {
      const pointerId = e.pointerId;
      touchPtsRef.current.set(pointerId, { x: e.clientX, y: e.clientY });

      // Always track touch release even at 1× so completed taps never linger for the next touch.
      const dropTouch = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        touchPtsRef.current.delete(pointerId);
        removeDropTouch();
        if (touchPtsRef.current.size < 2) {
          pinchRef.current = null;
          setGestureActive(false);
        }
      };
      const removeDropTouch = trackCleanup(() => {
        window.removeEventListener('pointerup', dropTouch);
        window.removeEventListener('pointercancel', dropTouch);
      });
      window.addEventListener('pointerup', dropTouch);
      window.addEventListener('pointercancel', dropTouch);

      if (touchPtsRef.current.size === 2 && !pinchRef.current) {
        const [a, b] = [...touchPtsRef.current.values()];
        const dist = Math.hypot(b.x - a.x, b.y - a.y);
        pinchRef.current = { dist: Math.max(1, dist), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
        panMovedRef.current = true;
        setGestureActive(true);
        const onTouchMove = (ev: PointerEvent) => {
          if (lockedRef?.current) {
            removePinch();
            pinchRef.current = null;
            setGestureActive(false);
            return;
          }
          if (!touchPtsRef.current.has(ev.pointerId)) return;
          touchPtsRef.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
          if (touchPtsRef.current.size !== 2 || !pinchRef.current) return;
          const [p1, p2] = [...touchPtsRef.current.values()];
          const newDist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
          const cx = (p1.x + p2.x) / 2;
          const cy = (p1.y + p2.y) / 2;
          const rect = viewportRef.current?.getBoundingClientRect();
          if (rect && rect.width > 0 && rect.height > 0) {
            const dx = cx - pinchRef.current.cx;
            const dy = cy - pinchRef.current.cy;
            const ratio = newDist / pinchRef.current.dist;
            const vx = clamp((cx - rect.left) / rect.width, 0, 1);
            const vy = clamp((cy - rect.top) / rect.height, 0, 1);
            const cur = viewRef.current;
            const nextScale = clamp(cur.scale * ratio, MIN_FREE_ZOOM, MAX_FREE_ZOOM);
            const zoomed = zoomAtPoint(cur, nextScale, vx, vy);
            setView(panView(zoomed, dx, dy, rect));
          }
          pinchRef.current = { dist: newDist, cx, cy };
        };
        const onTouchEnd = (ev: PointerEvent) => {
          touchPtsRef.current.delete(ev.pointerId);
          if (touchPtsRef.current.size < 2) {
            pinchRef.current = null;
            setGestureActive(false);
            scheduleClearPanMoved();
            removePinch();
          }
        };
        const removePinch = trackCleanup(() => {
          window.removeEventListener('pointermove', onTouchMove);
          window.removeEventListener('pointerup', onTouchEnd);
          window.removeEventListener('pointercancel', onTouchEnd);
        });
        window.addEventListener('pointermove', onTouchMove);
        window.addEventListener('pointerup', onTouchEnd);
        window.addEventListener('pointercancel', onTouchEnd);
        return;
      }
      if (touchPtsRef.current.size >= 2) return;
    }

    const canPan = (e.button === 0 || e.button === 1) && viewRef.current.scale > 1.001;
    if (!canPan) return;
    if (e.button === 1) e.preventDefault();

    const panPointerId = e.pointerId;
    let prevX = e.clientX;
    let prevY = e.clientY;
    let startX = e.clientX;
    let startY = e.clientY;
    let moved = false;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== panPointerId) return;
      if (lockedRef?.current || touchPtsRef.current.size >= 2) {
        prevX = ev.clientX;
        prevY = ev.clientY;
        startX = ev.clientX;
        startY = ev.clientY;
        return;
      }
      if (!moved && (Math.abs(ev.clientX - startX) > 4 || Math.abs(ev.clientY - startY) > 4)) {
        moved = true;
        panMovedRef.current = true;
        setGestureActive(true);
      }
      if (!moved) return;
      const rect = viewportRef.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        setView(cur => panView(cur, ev.clientX - prevX, ev.clientY - prevY, rect));
      }
      prevX = ev.clientX;
      prevY = ev.clientY;
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== panPointerId) return;
      removePan();
      setGestureActive(false);
      if (moved) scheduleClearPanMoved();
    };
    const removePan = trackCleanup(() => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    });

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [enabled, lockedRef, viewportRef, scheduleClearPanMoved, trackCleanup]);

  const handleDoubleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!enabled || lockedRef?.current || viewRef.current.scale <= 1.001) return;
    e.preventDefault();
    reset();
  }, [enabled, lockedRef, reset]);

  const consumePanMoved = useCallback(() => {
    if (!panMovedRef.current) return false;
    panMovedRef.current = false;
    return true;
  }, []);

  return {
    view,
    isZoomed: view.scale > 1.001,
    gestureActive,
    reset,
    handlePointerDown,
    handleDoubleClick,
    consumePanMoved,
  };
}
