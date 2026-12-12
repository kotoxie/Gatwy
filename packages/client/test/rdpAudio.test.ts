import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pcm16ToChannels, scheduleChunk, volumeToGain } from '../src/lib/rdpAudio.js';

function pcm(...samples: number[]): Uint8Array {
  const view = new DataView(new ArrayBuffer(samples.length * 2));
  samples.forEach((s, i) => view.setInt16(i * 2, s, true));
  return new Uint8Array(view.buffer);
}

describe('pcm16ToChannels', () => {
  it('deinterleaves stereo little-endian samples', () => {
    const [l, r] = pcm16ToChannels(pcm(0, 16384, -32768, 32767), 2);
    assert.deepEqual(Array.from(l), [0, -1]);
    assert.deepEqual(Array.from(r), [0.5, 32767 / 32768]);
  });

  it('reads mono', () => {
    const out = pcm16ToChannels(pcm(16384, -16384), 1);
    assert.equal(out.length, 1);
    assert.deepEqual(Array.from(out[0]), [0.5, -0.5]);
  });

  it('honours a byte offset into a larger buffer', () => {
    const backing = new Uint8Array(6);
    backing.set(pcm(16384, 16384), 2);
    const [l, r] = pcm16ToChannels(backing.subarray(2), 2);
    assert.deepEqual([l[0], r[0]], [0.5, 0.5]);
  });

  it('ignores a trailing partial frame', () => {
    const data = new Uint8Array([...pcm(1, 2), 0xff]);
    assert.equal(pcm16ToChannels(data, 2)[0].length, 1);
  });
});

describe('scheduleChunk', () => {
  it('starts an idle queue a little ahead of now', () => {
    assert.deepEqual(scheduleChunk(10, 0, 0.02), { start: 10.05, end: 10.07 });
  });

  it('appends to a running queue without a gap', () => {
    const slot = scheduleChunk(10, 10.2, 0.02)!;
    assert.equal(slot.start, 10.2);
    assert.ok(Math.abs(slot.end - 10.22) < 1e-9);
  });

  it('restarts after an underrun instead of scheduling in the past', () => {
    assert.equal(scheduleChunk(10, 9.5, 0.02)!.start, 10.05);
  });

  it('drops a chunk when too much is already queued', () => {
    assert.equal(scheduleChunk(10, 10.6, 0.02), null);
  });
});

describe('volumeToGain', () => {
  it('maps the ends to silence and full', () => {
    assert.equal(volumeToGain(0), 0);
    assert.equal(volumeToGain(1), 1);
    assert.equal(volumeToGain(Number.NaN), 0);
  });

  it('is monotonic and attenuates midway on a decibel scale', () => {
    const half = volumeToGain(0.5);
    assert.ok(half > volumeToGain(0.25) && half < volumeToGain(0.75));
    assert.ok(Math.abs(half - Math.pow(10, -25 / 20)) < 1e-9);
  });
});
