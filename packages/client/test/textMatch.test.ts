import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { splitMatches } from '../src/lib/textMatch.ts';

describe('splitMatches', () => {
  it('marks every case-insensitive occurrence and keeps the original casing', () => {
    assert.deepEqual(splitMatches('sudo RM -rf; rm x', 'rm'), [
      { text: 'sudo ', match: false },
      { text: 'RM', match: true },
      { text: ' -rf; ', match: false },
      { text: 'rm', match: true },
      { text: ' x', match: false },
    ]);
  });

  it('handles matches at both ends and back-to-back', () => {
    assert.deepEqual(splitMatches('aaa', 'a').map((s) => s.match), [true, true, true]);
    assert.deepEqual(splitMatches('ab', 'ab'), [{ text: 'ab', match: true }]);
  });

  it('returns plain text for an empty query or no match', () => {
    assert.deepEqual(splitMatches('ls -la', ''), [{ text: 'ls -la', match: false }]);
    assert.deepEqual(splitMatches('ls -la', 'cd'), [{ text: 'ls -la', match: false }]);
    assert.deepEqual(splitMatches('', 'x'), []);
  });
});
