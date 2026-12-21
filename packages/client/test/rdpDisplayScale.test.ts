import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  UNSCALED,
  cssCursorSize,
  desktopPixels,
  displayScale,
  physicalMillimetres,
} from '../src/lib/rdpDisplayScale.js';

describe('displayScale', () => {
  it('leaves the session unscaled when turned off or on an ordinary screen', () => {
    assert.deepEqual(displayScale(2, false, 1280, 720), UNSCALED);
    assert.deepEqual(displayScale(1, true, 1280, 720), UNSCALED);
    assert.deepEqual(displayScale(0.9, true, 1280, 720), UNSCALED);
    assert.deepEqual(displayScale(Number.NaN, true, 1280, 720), UNSCALED);
  });

  it('treats a ratio nearer 100% than 125% as unscaled', () => {
    assert.deepEqual(displayScale(1.1, true, 1280, 720), UNSCALED);
  });

  it('uses device pixels and the nearest Windows scale', () => {
    assert.deepEqual(displayScale(2, true, 1280, 720), { ratio: 2, percent: 200 });
    assert.deepEqual(displayScale(1.5, true, 1280, 720), { ratio: 1.5, percent: 150 });
    assert.deepEqual(displayScale(1.25, true, 1280, 720), { ratio: 1.25, percent: 125 });
    assert.deepEqual(displayScale(3, true, 1280, 720), { ratio: 3, percent: 300 });
    // A 2× screen at 110% browser zoom
    assert.deepEqual(displayScale(2.2, true, 1280, 720), { ratio: 2.2, percent: 225 });
  });

  it('keeps the desktop within what Display Control accepts', () => {
    const s = displayScale(2, true, 5120, 1440);
    assert.equal(s.ratio, 8192 / 5120);
    assert.equal(s.percent, 150);
    assert.ok(desktopPixels(5120, 1440, s).width <= 8192);
  });

  it('caps the ratio at 500%', () => {
    assert.deepEqual(displayScale(6, true, 800, 600), { ratio: 5, percent: 500 });
  });
});

describe('desktopPixels', () => {
  it('converts CSS pixels to device pixels', () => {
    assert.deepEqual(desktopPixels(1280, 720, { ratio: 2, percent: 200 }), { width: 2560, height: 1440 });
    assert.deepEqual(desktopPixels(1001, 701, { ratio: 1.25, percent: 125 }), { width: 1251, height: 876 });
    assert.deepEqual(desktopPixels(1280, 720, UNSCALED), { width: 1280, height: 720 });
  });
});

describe('physicalMillimetres', () => {
  it('measures pixels at 96 to the inch for 100%', () => {
    assert.equal(physicalMillimetres(1920, 100), 508);
    assert.equal(physicalMillimetres(3840, 200), 508);
  });

  it('stays within 10 to 10,000 mm', () => {
    assert.equal(physicalMillimetres(1, 500), 10);
    assert.equal(physicalMillimetres(1_000_000, 100), 10_000);
  });
});

describe('cssCursorSize', () => {
  it('shrinks a scaled pointer and its hotspot to CSS pixels', () => {
    assert.deepEqual(cssCursorSize(64, 64, 10, 20, 2), { width: 32, height: 32, hotspotX: 5, hotspotY: 10 });
  });

  it('leaves an unscaled pointer alone', () => {
    assert.deepEqual(cssCursorSize(32, 32, 3, 4, 1), { width: 32, height: 32, hotspotX: 3, hotspotY: 4 });
  });
});
