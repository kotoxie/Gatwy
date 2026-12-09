import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { shouldSendRdpDomain } from '../src/components/RdpSession.js';

describe('shouldSendRdpDomain', () => {
  it('sends an explicit domain for an unqualified Microsoft account address', () => {
    assert.equal(shouldSendRdpDomain('me@example.com', 'MicrosoftAccount'), true);
  });

  it('sends an explicit domain for an unqualified Windows username', () => {
    assert.equal(shouldSendRdpDomain('me', 'CORP'), true);
  });

  it('skips the separate domain when the username is already qualified', () => {
    assert.equal(shouldSendRdpDomain('CORP\\me', 'WORKGROUP'), false);
    assert.equal(shouldSendRdpDomain('MicrosoftAccount\\me@example.com', 'WORKGROUP'), false);
  });

  it('skips an absent or empty domain', () => {
    assert.equal(shouldSendRdpDomain('me@example.com'), false);
    assert.equal(shouldSendRdpDomain('me@example.com', ''), false);
  });
});
