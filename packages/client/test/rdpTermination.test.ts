import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_TERMINATION_MESSAGE, describeTermination, terminationReason } from '../src/lib/rdpTermination.js';

describe('describeTermination', () => {
  it('shows the server error info without its category tag', () => {
    assert.equal(
      describeTermination('[Protocol independent error] The idle session limit timer on the server has elapsed'),
      'The idle session limit timer on the server has elapsed.',
    );
    assert.equal(
      describeTermination('[Protocol independent error] Another user connected to the server, forcing the disconnection of the current connection'),
      'Another user connected to the server, forcing the disconnection of the current connection.',
    );
    assert.equal(describeTermination('[RDP specific code]: The server denied the connection'), 'The server denied the connection.');
  });

  it('names an unknown error code', () => {
    assert.equal(describeTermination('[Unknown error info] 0x0000ABCD'), 'The remote host ended the session (error 0x0000ABCD).');
  });

  it('words the MCS disconnect reasons', () => {
    assert.equal(describeTermination('server initiated disconnect'), 'The remote host ended the session.');
    assert.equal(describeTermination('user initiated disconnect'), DEFAULT_TERMINATION_MESSAGE);
    assert.equal(describeTermination('domain disconnected'), 'Domain disconnected.');
  });

  it('falls back to the default message when there is nothing to report', () => {
    assert.equal(describeTermination(''), DEFAULT_TERMINATION_MESSAGE);
    assert.equal(describeTermination(null), DEFAULT_TERMINATION_MESSAGE);
    assert.equal(describeTermination('[Protocol independent error] No error has occurred'), DEFAULT_TERMINATION_MESSAGE);
  });

  it('keeps a reason that already ends a sentence', () => {
    assert.equal(describeTermination('Session closed!'), 'Session closed!');
  });
});

describe('terminationReason', () => {
  it('calls the reason getter', () => {
    assert.equal(terminationReason({ reason: () => 'server initiated disconnect' }), 'server initiated disconnect');
  });

  it('returns null when there is no usable reason', () => {
    assert.equal(terminationReason(undefined), null);
    assert.equal(terminationReason({}), null);
    assert.equal(terminationReason({ reason: 'not a function' }), null);
    assert.equal(terminationReason({ reason: () => 42 }), null);
    assert.equal(terminationReason({ reason: () => { throw new Error('freed'); } }), null);
  });
});
