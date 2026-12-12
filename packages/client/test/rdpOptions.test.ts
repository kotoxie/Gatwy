import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_RDP_OPTIONS, rdpOptionsFromExtra, rdpOptionsToExtra } from '../src/lib/rdpOptions.js';

describe('rdpOptions', () => {
  it('defaults a connection without stored options', () => {
    assert.deepEqual(rdpOptionsFromExtra(null), DEFAULT_RDP_OPTIONS);
    assert.deepEqual(rdpOptionsFromExtra({}), DEFAULT_RDP_OPTIONS);
  });

  it('stores nothing for the defaults', () => {
    assert.deepEqual(rdpOptionsToExtra(DEFAULT_RDP_OPTIONS), {});
  });

  it('round-trips H.264 off', () => {
    const extra = rdpOptionsToExtra({ ...DEFAULT_RDP_OPTIONS, h264: false });
    assert.deepEqual(extra, { h264: false });
    assert.equal(rdpOptionsFromExtra(extra).h264, false);
  });
});
