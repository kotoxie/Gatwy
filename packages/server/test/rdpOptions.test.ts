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
});

describe('rdpSessionOptions', () => {
  it('defaults when nothing is stored or the JSON is broken', () => {
    assert.deepEqual(rdpSessionOptions(null), { h264: true });
    assert.deepEqual(rdpSessionOptions('{not json'), { h264: true });
    assert.deepEqual(rdpSessionOptions('[1]'), { h264: true });
  });

  it('reads h264 and ignores unrelated fields', () => {
    assert.deepEqual(rdpSessionOptions(JSON.stringify({ h264: false, secret: 'x' })), { h264: false });
  });
});
