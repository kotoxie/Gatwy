import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { rdpSessionOptions, validateRdpExtra } from '../src/services/rdpOptions.js';

describe('validateRdpExtra', () => {
  it('accepts no options at all', () => {
    assert.equal(validateRdpExtra(undefined), null);
    assert.equal(validateRdpExtra(null), null);
    assert.equal(validateRdpExtra({}), null);
  });

  it('rejects a non-object', () => {
    assert.notEqual(validateRdpExtra('x'), null);
    assert.notEqual(validateRdpExtra([]), null);
  });

  it('checks h264', () => {
    assert.equal(validateRdpExtra({ h264: false }), null);
    assert.notEqual(validateRdpExtra({ h264: 'no' }), null);
  });

  it('checks performanceFlags against the defined TS_PERF bits', () => {
    assert.equal(validateRdpExtra({ performanceFlags: 0 }), null);
    assert.equal(validateRdpExtra({ performanceFlags: 0x1ef }), null);
    assert.notEqual(validateRdpExtra({ performanceFlags: 0x10 }), null, 'reserved bit');
    assert.notEqual(validateRdpExtra({ performanceFlags: 0x200 }), null, 'undefined bit');
    assert.notEqual(validateRdpExtra({ performanceFlags: -1 }), null);
    assert.notEqual(validateRdpExtra({ performanceFlags: 1.5 }), null);
    assert.notEqual(validateRdpExtra({ performanceFlags: '1' }), null);
  });

  it('checks the virtual monitor count', () => {
    assert.equal(validateRdpExtra({ monitors: 1 }), null);
    assert.equal(validateRdpExtra({ monitors: 4 }), null);
    assert.notEqual(validateRdpExtra({ monitors: 0 }), null);
    assert.notEqual(validateRdpExtra({ monitors: 5 }), null);
    assert.notEqual(validateRdpExtra({ monitors: 2.5 }), null);
  });

  it('checks driveRedirection', () => {
    assert.equal(validateRdpExtra({ driveRedirection: true }), null);
    assert.notEqual(validateRdpExtra({ driveRedirection: 'yes' }), null);
  });
});

describe('audio option', () => {
  it('validates it as a boolean', () => {
    assert.equal(validateRdpExtra({ audio: false }), null);
    assert.notEqual(validateRdpExtra({ audio: 'off' }), null);
  });

  it('defaults to on and is only off when stored as false', () => {
    assert.equal(rdpSessionOptions(null).audio, true);
    assert.equal(rdpSessionOptions(JSON.stringify({ audio: false })).audio, false);
    assert.equal(rdpSessionOptions(JSON.stringify({ audio: 0 })).audio, true);
  });
});

describe('hiDpi option', () => {
  it('validates it as a boolean', () => {
    assert.equal(validateRdpExtra({ hiDpi: true }), null);
    assert.notEqual(validateRdpExtra({ hiDpi: 'yes' }), null);
  });

  it('defaults to off and is only on when stored as true', () => {
    assert.equal(rdpSessionOptions(null).hiDpi, false);
    assert.equal(rdpSessionOptions(JSON.stringify({ hiDpi: true })).hiDpi, true);
    assert.equal(rdpSessionOptions(JSON.stringify({ hiDpi: 1 })).hiDpi, false);
  });
});

describe('rdpSessionOptions drive', () => {
  it('is off unless the connection turns it on', () => {
    assert.equal(rdpSessionOptions(null).drive, false);
    assert.equal(rdpSessionOptions(JSON.stringify({ driveRedirection: true })).drive, true);
  });

  it('is off whenever the admin disallows it', () => {
    assert.equal(rdpSessionOptions(JSON.stringify({ driveRedirection: true }), false).drive, false);
  });
});

describe('keyboard layout', () => {
  it('validates an input locale identifier', () => {
    assert.equal(validateRdpExtra({ keyboardLayout: 0, audio: true, hiDpi: false }), null);
    assert.equal(validateRdpExtra({ keyboardLayout: 0x20409 }), null);
    assert.notEqual(validateRdpExtra({ keyboardLayout: -1 }), null);
    assert.notEqual(validateRdpExtra({ keyboardLayout: 0x1_0000_0000 }), null);
    assert.notEqual(validateRdpExtra({ keyboardLayout: '0409' }), null);
  });

  it('reads a stored layout and defaults to the server layout', () => {
    assert.equal(rdpSessionOptions(JSON.stringify({ keyboardLayout: 0x809 })).keyboardLayout, 0x809);
    assert.equal(rdpSessionOptions(JSON.stringify({ keyboardLayout: 'x' })).keyboardLayout, 0);
  });
});

describe('rdpSessionOptions', () => {
  it('defaults when nothing is stored or the JSON is broken', () => {
    assert.deepEqual(rdpSessionOptions(null), { h264: true, performanceFlags: 0x86, monitors: 1, drive: false, keyboardLayout: 0, audio: true, hiDpi: false });
    assert.deepEqual(rdpSessionOptions('{not json'), { h264: true, performanceFlags: 0x86, monitors: 1, drive: false, keyboardLayout: 0, audio: true, hiDpi: false });
    assert.deepEqual(rdpSessionOptions('[1]'), { h264: true, performanceFlags: 0x86, monitors: 1, drive: false, keyboardLayout: 0, audio: true, hiDpi: false });
  });

  it('reads h264 and ignores unrelated fields', () => {
    assert.deepEqual(rdpSessionOptions(JSON.stringify({ h264: false, secret: 'x' })), { h264: false, performanceFlags: 0x86, monitors: 1, drive: false, keyboardLayout: 0, audio: true, hiDpi: false });
  });

  it('reads stored performanceFlags and drops invalid ones', () => {
    assert.equal(rdpSessionOptions(JSON.stringify({ performanceFlags: 0x1 })).performanceFlags, 0x1);
    assert.equal(rdpSessionOptions(JSON.stringify({ performanceFlags: 0x10 })).performanceFlags, 0x86);
  });

  it('reads a stored monitor count and drops an invalid one', () => {
    assert.equal(rdpSessionOptions(JSON.stringify({ monitors: 3 })).monitors, 3);
    assert.equal(rdpSessionOptions(JSON.stringify({ monitors: 9 })).monitors, 1);
  });
});
