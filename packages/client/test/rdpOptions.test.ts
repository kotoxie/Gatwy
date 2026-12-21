import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BEST_QUALITY_PERFORMANCE_FLAGS,
  DEFAULT_RDP_OPTIONS,
  KEYBOARD_LAYOUTS,
  qualityPresetOf,
  rdpSectionSummaries,
  LOW_BANDWIDTH_PERFORMANCE_FLAGS,
  PERFORMANCE_FLAG_OPTIONS,
  performanceFeatureOn,
  rdpOptionsFromExtra,
  rdpOptionsToExtra,
  setPerformanceFeature,
} from '../src/lib/rdpOptions.js';

const option = (label: string) => PERFORMANCE_FLAG_OPTIONS.find((o) => o.label === label)!;

describe('quality presets', () => {
  it('recognises each preset and calls anything else custom', () => {
    assert.equal(qualityPresetOf(DEFAULT_RDP_OPTIONS.performanceFlags), 'default');
    assert.equal(qualityPresetOf(LOW_BANDWIDTH_PERFORMANCE_FLAGS), 'low');
    assert.equal(qualityPresetOf(BEST_QUALITY_PERFORMANCE_FLAGS), 'best');
    assert.equal(qualityPresetOf(0x1), 'custom');
  });

  it('turns every feature on in the best-quality preset', () => {
    for (const o of PERFORMANCE_FLAG_OPTIONS) {
      assert.equal(performanceFeatureOn(BEST_QUALITY_PERFORMANCE_FLAGS, o), true, o.label);
    }
  });
});

describe('rdpSectionSummaries', () => {
  it('is empty for the defaults', () => {
    assert.deepEqual(rdpSectionSummaries(DEFAULT_RDP_OPTIONS), { display: '', performance: '', devices: '' });
  });

  it('lists only what changed', () => {
    const s = rdpSectionSummaries({
      ...DEFAULT_RDP_OPTIONS,
      monitors: 2, h264: false, performanceFlags: LOW_BANDWIDTH_PERFORMANCE_FLAGS,
      keyboardLayout: 0x809, driveRedirection: true, audio: false, hiDpi: true,
    });
    assert.deepEqual(s, {
      display: '2 monitors, H.264 off, sharp text',
      performance: 'Low bandwidth',
      devices: 'English (United Kingdom) keyboard, audio off, browser drive',
    });
    assert.equal(rdpSectionSummaries({ ...DEFAULT_RDP_OPTIONS, performanceFlags: 0x1 }).performance, 'Custom');
  });
});

describe('performance flags', () => {
  it('reads the IronRDP default as wallpaper and font smoothing on, animations off', () => {
    const flags = DEFAULT_RDP_OPTIONS.performanceFlags;
    assert.equal(performanceFeatureOn(flags, option('Desktop wallpaper')), true);
    assert.equal(performanceFeatureOn(flags, option('Menu and window animations')), false);
    assert.equal(performanceFeatureOn(flags, option('Font smoothing')), true);
    assert.equal(performanceFeatureOn(flags, option('Desktop composition')), false);
  });

  it('sets a disable bit to hide a feature and an enable bit to show one', () => {
    assert.equal(setPerformanceFeature(0, option('Desktop wallpaper'), false), 0x1);
    assert.equal(setPerformanceFeature(0x1, option('Desktop wallpaper'), true), 0);
    assert.equal(setPerformanceFeature(0, option('Desktop composition'), true), 0x100);
    assert.equal(setPerformanceFeature(0x100, option('Desktop composition'), false), 0);
  });

  it('turns every feature off in the low-bandwidth preset', () => {
    for (const o of PERFORMANCE_FLAG_OPTIONS) {
      assert.equal(performanceFeatureOn(LOW_BANDWIDTH_PERFORMANCE_FLAGS, o), false, o.label);
    }
  });

  it('round-trips custom flags and ignores invalid stored ones', () => {
    const extra = rdpOptionsToExtra({ ...DEFAULT_RDP_OPTIONS, performanceFlags: 0x1 });
    assert.deepEqual(extra, { performanceFlags: 0x1 });
    assert.equal(rdpOptionsFromExtra(extra).performanceFlags, 0x1);
    assert.equal(rdpOptionsFromExtra({ performanceFlags: 0x10 }).performanceFlags, DEFAULT_RDP_OPTIONS.performanceFlags);
  });
});

describe('rdpOptions', () => {
  it('defaults a connection without stored options', () => {
    assert.deepEqual(rdpOptionsFromExtra(null), DEFAULT_RDP_OPTIONS);
    assert.deepEqual(rdpOptionsFromExtra({}), DEFAULT_RDP_OPTIONS);
  });

  it('stores nothing for the defaults', () => {
    assert.deepEqual(rdpOptionsToExtra(DEFAULT_RDP_OPTIONS), {});
  });

  it('keeps the browser drive off unless explicitly on', () => {
    assert.equal(DEFAULT_RDP_OPTIONS.audio, true);
    assert.deepEqual(rdpOptionsToExtra({ ...DEFAULT_RDP_OPTIONS, audio: false }), { audio: false });
    assert.equal(rdpOptionsFromExtra({ audio: false }).audio, false);
    assert.equal(rdpOptionsFromExtra({ audio: 'no' }).audio, true);
    assert.equal(DEFAULT_RDP_OPTIONS.driveRedirection, false);
    assert.equal(rdpOptionsFromExtra({ driveRedirection: 'yes' }).driveRedirection, false);
    const extra = rdpOptionsToExtra({ ...DEFAULT_RDP_OPTIONS, driveRedirection: true });
    assert.deepEqual(extra, { driveRedirection: true });
    assert.equal(rdpOptionsFromExtra(extra).driveRedirection, true);
  });

  it('round-trips a keyboard layout and lists unique layouts', () => {
    const extra = rdpOptionsToExtra({ ...DEFAULT_RDP_OPTIONS, keyboardLayout: 0x809 });
    assert.deepEqual(extra, { keyboardLayout: 0x809 });
    assert.equal(rdpOptionsFromExtra(extra).keyboardLayout, 0x809);
    assert.equal(rdpOptionsFromExtra({ keyboardLayout: -5 }).keyboardLayout, 0);
    assert.equal(new Set(KEYBOARD_LAYOUTS.map((l) => l.id)).size, KEYBOARD_LAYOUTS.length);
  });

  it('round-trips H.264 off', () => {
    const extra = rdpOptionsToExtra({ ...DEFAULT_RDP_OPTIONS, h264: false });
    assert.deepEqual(extra, { h264: false });
    assert.equal(rdpOptionsFromExtra(extra).h264, false);
  });

  it('keeps sharp text off unless explicitly on, and round-trips it', () => {
    assert.equal(DEFAULT_RDP_OPTIONS.hiDpi, false);
    assert.equal(rdpOptionsFromExtra({ hiDpi: 'yes' }).hiDpi, false);
    const extra = rdpOptionsToExtra({ ...DEFAULT_RDP_OPTIONS, hiDpi: true });
    assert.deepEqual(extra, { hiDpi: true });
    assert.equal(rdpOptionsFromExtra(extra).hiDpi, true);
  });
});
