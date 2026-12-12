import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { layoutNeedsRebuild, splitMonitors } from '../src/lib/rdpMonitors.js';

describe('splitMonitors', () => {
  it('does not split a single monitor', () => {
    assert.equal(splitMonitors(3440, 1440, 1), null);
    assert.equal(splitMonitors(3440, 1440, 0), null);
  });

  it('splits an ultrawide screen in two, primary on the left', () => {
    assert.deepEqual(splitMonitors(3440, 1440, 2), [
      { left: 0, top: 0, right: 1719, bottom: 1439, primary: true },
      { left: 1720, top: 0, right: 3439, bottom: 1439, primary: false },
    ]);
  });

  it('keeps widths even and gives the remainder to the last monitor', () => {
    const rects = splitMonitors(1001, 600, 3)!;
    assert.equal(rects.length, 3);
    assert.deepEqual(rects.map((r) => r.right - r.left + 1), [332, 332, 337]);
    assert.equal(rects[2].right, 1000);
    assert.equal(rects.filter((r) => r.primary).length, 1);
  });

  it('refuses a split that would make a monitor too small', () => {
    assert.equal(splitMonitors(700, 600, 4), null);
    assert.equal(splitMonitors(1920, 150, 2), null);
    assert.equal(splitMonitors(3840, 1080, 5), null);
  });
});

describe('layoutNeedsRebuild', () => {
  it('ignores a few pixels and rebuilds on a real change', () => {
    assert.equal(layoutNeedsRebuild({ width: 1920, height: 1080 }, { width: 1924, height: 1080 }), false);
    assert.equal(layoutNeedsRebuild({ width: 1920, height: 1080 }, { width: 2560, height: 1440 }), true);
  });
});
