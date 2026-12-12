import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { needsCredentialPrompt, toRdpCredentials } from '../src/lib/rdpCredentials.js';

describe('toRdpCredentials', () => {
  it('passes a plain username through', () => {
    assert.deepEqual(toRdpCredentials('admin', 'pw'), { username: 'admin', password: 'pw' });
  });

  it('keeps an email-shaped username whole', () => {
    assert.deepEqual(toRdpCredentials('me@example.com', 'pw'), { username: 'me@example.com', password: 'pw' });
  });

  it('splits DOMAIN\\user into username and domain', () => {
    assert.deepEqual(toRdpCredentials('CORP\\me', 'pw'), { username: 'me', password: 'pw', domain: 'CORP' });
  });

  it('splits a qualified Microsoft account address at the backslash only', () => {
    assert.deepEqual(toRdpCredentials('MicrosoftAccount\\me@example.com', 'pw'), {
      username: 'me@example.com', password: 'pw', domain: 'MicrosoftAccount',
    });
  });

  it('does not treat a leading backslash as an empty domain', () => {
    assert.deepEqual(toRdpCredentials('\\me', 'pw'), { username: '\\me', password: 'pw' });
  });
});

describe('needsCredentialPrompt', () => {
  it('is false when both are stored', () => {
    assert.equal(needsCredentialPrompt('me', 'pw'), false);
  });

  it('is true when the username or password is missing', () => {
    assert.equal(needsCredentialPrompt('', 'pw'), true);
    assert.equal(needsCredentialPrompt('  ', 'pw'), true);
    assert.equal(needsCredentialPrompt('me', ''), true);
  });
});
