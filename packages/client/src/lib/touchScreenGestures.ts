/**
 * Touchscreen gestures for a remote desktop: the finger is the pointer.
 *
 * - Tap: left click where you touch. A second tap close to the first, soon after,
 *   lands on the same spot so the remote sees a double-click.
 * - Drag: hold the left button down from where the finger started (move windows, select text).
 * - Long press: right click where you touch.
 * - Two-finger tap: right click between the fingers. Two-finger drag: scroll.
 *
 * Pure state machine: feed it touch points (client coordinates) and it returns
 * mouse actions. The caller schedules {@link LONG_PRESS_MS} timers and calls `timeout`.
 */

export interface Point { x: number; y: number }

export type TouchAction =
  | { kind: 'move'; x: number; y: number }
  | { kind: 'down'; button: 0 | 2 }
  | { kind: 'up'; button: 0 | 2 }
  /** Finger travel between two-finger samples, at the point between the fingers. */
  | { kind: 'scroll'; x: number; y: number; dx: number; dy: number };

export const LONG_PRESS_MS = 550;
export const TWO_FINGER_TAP_MS = 400;
export const DOUBLE_TAP_MS = 400;
export const DOUBLE_TAP_RADIUS = 30;
export const MOVE_SLOP = 10;
export const SCROLL_SLOP = 14;

type State =
  /** No fingers down. */
  | 'idle'
  /** One finger down and it is not yet clear what it is doing. */
  | 'pending'
  | 'dragging'
  | 'twoFinger'
  /** Gesture finished (long press, two-finger tap); ignore fingers until all lift. */
  | 'done';

const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function click(at: Point, button: 0 | 2): TouchAction[] {
  return [{ kind: 'move', x: at.x, y: at.y }, { kind: 'down', button }, { kind: 'up', button }];
}

export class TouchScreenGestures {
  private state: State = 'idle';
  private start: Point = { x: 0, y: 0 };
  private startTime = 0;
  private last: Point = { x: 0, y: 0 };
  private twoStartTime = 0;
  private twoStartMid: Point = { x: 0, y: 0 };
  private lastMid: Point = { x: 0, y: 0 };
  private scrollTravel = 0;
  private scrolling = false;
  private lastTap: { at: Point; time: number } | null = null;

  /** True while a single finger may still become a long press; the caller arms a timer. */
  get awaitingLongPress(): boolean {
    return this.state === 'pending';
  }

  /** Fingers that just touched down; `touches` lists every finger now on the screen. */
  touchStart(touches: Point[], now: number): TouchAction[] {
    if (touches.length === 0) return [];
    if (this.state === 'idle' && touches.length === 1) {
      this.state = 'pending';
      this.start = touches[0];
      this.last = touches[0];
      this.startTime = now;
      return [];
    }
    if ((this.state === 'idle' || this.state === 'pending') && touches.length >= 2) {
      this.state = 'twoFinger';
      this.twoStartTime = now;
      this.twoStartMid = mid(touches[0], touches[1]);
      this.lastMid = this.twoStartMid;
      this.scrollTravel = 0;
      this.scrolling = false;
    }
    // Extra fingers during a drag or a finished gesture are ignored.
    return [];
  }

  touchMove(touches: Point[]): TouchAction[] {
    if (touches.length === 0) return [];
    if (this.state === 'pending' && touches.length === 1) {
      const p = touches[0];
      if (Math.hypot(p.x - this.start.x, p.y - this.start.y) <= MOVE_SLOP) return [];
      // The drag grabs whatever was under the finger when it touched down.
      this.state = 'dragging';
      this.last = p;
      return [
        { kind: 'move', x: this.start.x, y: this.start.y },
        { kind: 'down', button: 0 },
        { kind: 'move', x: p.x, y: p.y },
      ];
    }
    if (this.state === 'dragging') {
      this.last = touches[0];
      return [{ kind: 'move', x: touches[0].x, y: touches[0].y }];
    }
    if (this.state === 'twoFinger' && touches.length >= 2) {
      const m = mid(touches[0], touches[1]);
      const dx = m.x - this.lastMid.x;
      const dy = m.y - this.lastMid.y;
      this.lastMid = m;
      this.scrollTravel += Math.hypot(dx, dy);
      if (this.scrollTravel > SCROLL_SLOP) this.scrolling = true;
      return this.scrolling ? [{ kind: 'scroll', x: m.x, y: m.y, dx, dy }] : [];
    }
    return [];
  }

  /** A finger lifted; `remaining` lists the fingers still down. */
  touchEnd(remaining: Point[], now: number): TouchAction[] {
    let out: TouchAction[] = [];
    switch (this.state) {
      case 'pending': {
        if (remaining.length > 0) break;
        let at = this.start;
        const prev = this.lastTap;
        if (prev && now - prev.time <= DOUBLE_TAP_MS
          && Math.hypot(at.x - prev.at.x, at.y - prev.at.y) <= DOUBLE_TAP_RADIUS) {
          at = prev.at;
          this.lastTap = null;
        } else {
          this.lastTap = { at, time: now };
        }
        out = click(at, 0);
        break;
      }
      case 'dragging':
        if (remaining.length > 0) break;
        out = [{ kind: 'up', button: 0 }];
        this.lastTap = null;
        break;
      case 'twoFinger':
        // The first finger to lift ends the gesture; a quick, still two-finger touch is a right click.
        if (!this.scrolling && now - this.twoStartTime <= TWO_FINGER_TAP_MS) out = click(this.twoStartMid, 2);
        this.lastTap = null;
        this.state = 'done';
        break;
      default:
        break;
    }
    if (remaining.length === 0) this.state = 'idle';
    else if (this.state === 'pending') this.state = 'done';
    return out;
  }

  /** Call when the long-press timer fires. */
  timeout(now: number): TouchAction[] {
    if (this.state !== 'pending' || now - this.startTime < LONG_PRESS_MS) return [];
    this.state = 'done';
    this.lastTap = null;
    return click(this.start, 2);
  }

  /** Touch cancelled by the browser, or the overlay is going away: release anything held. */
  cancel(): TouchAction[] {
    const held = this.state === 'dragging';
    this.state = 'idle';
    this.lastTap = null;
    return held ? [{ kind: 'up', button: 0 }] : [];
  }
}
