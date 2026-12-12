import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DOUBLE_TAP_MS, LONG_PRESS_MS, MOVE_SLOP, TWO_FINGER_TAP_MS, TouchScreenGestures,
} from '../src/lib/touchScreenGestures.ts';

const p = (x: number, y: number) => ({ x, y });
const leftClick = (x: number, y: number) => [
  { kind: 'move', x, y }, { kind: 'down', button: 0 }, { kind: 'up', button: 0 },
];
const rightClick = (x: number, y: number) => [
  { kind: 'move', x, y }, { kind: 'down', button: 2 }, { kind: 'up', button: 2 },
];

describe('TouchScreenGestures', () => {
  it('taps left-click where the finger touched', () => {
    const g = new TouchScreenGestures();
    assert.deepEqual(g.touchStart([p(100, 50)], 0), []);
    assert.equal(g.awaitingLongPress, true);
    // Small jitter inside the slop is still a tap.
    assert.deepEqual(g.touchMove([p(100 + MOVE_SLOP - 1, 50)]), []);
    assert.deepEqual(g.touchEnd([], 120), leftClick(100, 50));
    assert.equal(g.awaitingLongPress, false);
  });

  it('snaps a quick second tap nearby onto the first, so it double-clicks', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(100, 50)], 0);
    g.touchEnd([], 80);
    g.touchStart([p(112, 58)], 200);
    assert.deepEqual(g.touchEnd([], 260), leftClick(100, 50));
    // A third tap starts a new pair rather than snapping again.
    g.touchStart([p(112, 58)], 400);
    assert.deepEqual(g.touchEnd([], 450), leftClick(112, 58));
  });

  it('does not snap a slow or distant second tap', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(100, 50)], 0);
    g.touchEnd([], 80);
    g.touchStart([p(105, 50)], 80 + DOUBLE_TAP_MS + 1);
    assert.deepEqual(g.touchEnd([], 80 + DOUBLE_TAP_MS + 50), leftClick(105, 50));
    g.touchStart([p(300, 300)], 1000);
    assert.deepEqual(g.touchEnd([], 1050), leftClick(300, 300));
  });

  it('drags with the left button from where the finger started', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(10, 10)], 0);
    assert.deepEqual(g.touchMove([p(40, 10)]), [
      { kind: 'move', x: 10, y: 10 }, { kind: 'down', button: 0 }, { kind: 'move', x: 40, y: 10 },
    ]);
    assert.equal(g.awaitingLongPress, false);
    assert.deepEqual(g.touchMove([p(60, 30)]), [{ kind: 'move', x: 60, y: 30 }]);
    // A second finger during a drag is ignored; the drag ends when all fingers lift.
    assert.deepEqual(g.touchStart([p(60, 30), p(200, 200)], 300), []);
    assert.deepEqual(g.touchEnd([p(60, 30)], 350), []);
    assert.deepEqual(g.touchEnd([], 400), [{ kind: 'up', button: 0 }]);
  });

  it('long-presses into a right click, then ignores the finger', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(70, 80)], 0);
    assert.deepEqual(g.timeout(LONG_PRESS_MS - 1), []);
    assert.deepEqual(g.timeout(LONG_PRESS_MS), rightClick(70, 80));
    assert.deepEqual(g.touchMove([p(200, 200)]), []);
    assert.deepEqual(g.touchEnd([], LONG_PRESS_MS + 100), []);
    // A stale timer after the finger lifted does nothing.
    g.touchStart([p(1, 1)], 2000);
    g.touchEnd([], 2050);
    assert.deepEqual(g.timeout(5000), []);
  });

  it('two-finger tap right-clicks between the fingers', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(100, 100)], 0);
    g.touchStart([p(100, 100), p(140, 120)], 30);
    assert.equal(g.awaitingLongPress, false);
    assert.deepEqual(g.touchEnd([p(140, 120)], 150), rightClick(120, 110));
    assert.deepEqual(g.touchEnd([], 170), []);
  });

  it('a slow two-finger touch does nothing', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(0, 0), p(40, 0)], 0);
    assert.deepEqual(g.touchEnd([], TWO_FINGER_TAP_MS + 1), []);
  });

  it('two-finger drag scrolls by the finger travel and never clicks', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(100, 100), p(140, 100)], 0);
    assert.deepEqual(g.touchMove([p(100, 105), p(140, 105)]), []); // inside the scroll slop
    assert.deepEqual(g.touchMove([p(100, 125), p(140, 125)]), [{ kind: 'scroll', x: 120, y: 125, dx: 0, dy: 20 }]);
    assert.deepEqual(g.touchEnd([p(140, 125)], 100), []);
    // The leftover finger neither moves nor clicks.
    assert.deepEqual(g.touchMove([p(10, 10)]), []);
    assert.deepEqual(g.touchEnd([], 200), []);
  });

  it('cancel releases a held button', () => {
    const g = new TouchScreenGestures();
    g.touchStart([p(0, 0)], 0);
    g.touchMove([p(50, 0)]);
    assert.deepEqual(g.cancel(), [{ kind: 'up', button: 0 }]);
    assert.deepEqual(g.cancel(), []);
  });
});
