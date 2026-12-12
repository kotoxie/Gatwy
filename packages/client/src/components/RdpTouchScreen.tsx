import { useEffect, useRef, type RefObject } from 'react';
import { LONG_PRESS_MS, TouchScreenGestures, type Point, type TouchAction } from '../lib/touchScreenGestures';
import { createWheelAcc, feedWheel } from '../lib/vncWheel';

interface RdpTouchScreenProps {
  /** Element that contains the RDP canvas. */
  hostRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
}

function pointsOf(list: TouchList): Point[] {
  return Array.from(list, (t) => ({ x: t.clientX, y: t.clientY }));
}

/**
 * Touchscreen input for RDP: the finger is the pointer (see TouchScreenGestures).
 * An overlay takes the touches and replays them as mouse events on the canvas, so
 * they go through the session's normal mouse handlers (scaling, focus, recording).
 */
export function RdpTouchScreen({ hostRef, enabled }: RdpTouchScreenProps) {
  const overlayRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!enabled) return;
    const overlay = overlayRef.current;
    if (!overlay) return;

    const gestures = new TouchScreenGestures();
    let wheelAcc = createWheelAcc();
    let pointer: Point = { x: 0, y: 0 };
    let buttons = 0;
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;

    const canvasNow = () => hostRef.current?.querySelector('canvas') ?? null;

    const fire = (canvas: HTMLCanvasElement, type: 'mousemove' | 'mousedown' | 'mouseup', button: number) => {
      canvas.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, view: window,
        clientX: pointer.x, clientY: pointer.y, button, buttons,
        detail: type === 'mousemove' ? 0 : 1,
      }));
    };

    const apply = (actions: TouchAction[]) => {
      const canvas = canvasNow();
      if (!canvas || actions.length === 0) return;
      const r = canvas.getBoundingClientRect();
      for (const a of actions) {
        if (a.kind === 'move') {
          // Keep the pointer on the picture even when a drag leaves it.
          pointer = {
            x: Math.max(r.left, Math.min(r.right - 1, a.x)),
            y: Math.max(r.top, Math.min(r.bottom - 1, a.y)),
          };
          fire(canvas, 'mousemove', 0);
        } else if (a.kind === 'down') {
          buttons |= a.button === 0 ? 1 : 2;
          fire(canvas, 'mousedown', a.button);
        } else if (a.kind === 'up') {
          buttons &= ~(a.button === 0 ? 1 : 2);
          fire(canvas, 'mouseup', a.button);
        } else {
          feedWheel(canvas, a.x, a.y, a.dx, a.dy, wheelAcc);
        }
      }
    };

    const clearLongPress = () => {
      if (longPressTimer !== null) { clearTimeout(longPressTimer); longPressTimer = null; }
    };

    const onStart = (e: TouchEvent) => {
      e.preventDefault();
      e.stopPropagation();
      apply(gestures.touchStart(pointsOf(e.touches), Date.now()));
      clearLongPress();
      if (gestures.awaitingLongPress) {
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          apply(gestures.timeout(Date.now()));
        }, LONG_PRESS_MS);
      }
    };

    const onMove = (e: TouchEvent) => {
      e.preventDefault();
      e.stopPropagation();
      apply(gestures.touchMove(pointsOf(e.touches)));
      if (!gestures.awaitingLongPress) clearLongPress();
    };

    const onEnd = (e: TouchEvent) => {
      e.preventDefault();
      e.stopPropagation();
      apply(gestures.touchEnd(pointsOf(e.touches), Date.now()));
      if (!gestures.awaitingLongPress) clearLongPress();
      if (e.touches.length === 0) wheelAcc = createWheelAcc();
    };

    const onCancel = (e: TouchEvent) => {
      e.preventDefault();
      clearLongPress();
      apply(gestures.cancel());
      wheelAcc = createWheelAcc();
    };

    // Stop the browser's own zoom/double-tap handling and the mouse events it emulates from touches.
    const block = (e: Event) => e.preventDefault();

    const opts: AddEventListenerOptions = { passive: false, capture: true };
    overlay.addEventListener('touchstart', onStart, opts);
    overlay.addEventListener('touchmove', onMove, opts);
    overlay.addEventListener('touchend', onEnd, opts);
    overlay.addEventListener('touchcancel', onCancel, opts);
    for (const type of ['gesturestart', 'gesturechange', 'gestureend', 'dblclick', 'click', 'contextmenu']) {
      overlay.addEventListener(type, block, opts);
    }

    return () => {
      clearLongPress();
      apply(gestures.cancel());
      overlay.removeEventListener('touchstart', onStart, opts);
      overlay.removeEventListener('touchmove', onMove, opts);
      overlay.removeEventListener('touchend', onEnd, opts);
      overlay.removeEventListener('touchcancel', onCancel, opts);
      for (const type of ['gesturestart', 'gesturechange', 'gestureend', 'dblclick', 'click', 'contextmenu']) {
        overlay.removeEventListener(type, block, opts);
      }
    };
  }, [enabled, hostRef]);

  if (!enabled) return null;

  return (
    <div
      ref={overlayRef}
      className="absolute inset-0 z-10"
      style={{ touchAction: 'none', WebkitUserSelect: 'none', userSelect: 'none', WebkitTouchCallout: 'none' }}
    />
  );
}
