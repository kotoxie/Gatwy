import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WHATS_NEW, shouldShowWhatsNew, visibleItems, whatsNewFor } from '../src/whatsNew.ts';

describe('whatsNew', () => {
  const entry = whatsNewFor('1.3.0')!;

  it('has an entry for 1.3.0 and none for unknown versions', () => {
    assert.ok(entry);
    assert.equal(whatsNewFor('0.0.1'), undefined);
    assert.equal(whatsNewFor(null), undefined);
  });

  it('keeps versions unique', () => {
    assert.equal(new Set(WHATS_NEW.map((e) => e.version)).size, WHATS_NEW.length);
  });

  it('hides admin-only items from other users', () => {
    const user = visibleItems(entry, []).map((i) => i.title);
    const admin = visibleItems(entry, ['settings.manage']).map((i) => i.title);
    assert.ok(!user.includes('SIEM forwarding'));
    assert.ok(admin.includes('SIEM forwarding'));
    assert.equal(admin.length, user.length + 1);
  });

  it('shows once per version, only when enabled and there is something to show', () => {
    assert.equal(shouldShowWhatsNew({ version: '1.3.0', seenVersion: '', enabled: true }, []), true);
    assert.equal(shouldShowWhatsNew({ version: '1.3.0', seenVersion: '1.2.5', enabled: true }, []), true);
    assert.equal(shouldShowWhatsNew({ version: '1.3.0', seenVersion: '1.3.0', enabled: true }, []), false);
    assert.equal(shouldShowWhatsNew({ version: '1.3.0', seenVersion: '', enabled: false }, []), false);
    assert.equal(shouldShowWhatsNew({ version: '1.3.1', seenVersion: '1.3.0', enabled: true }, []), false);
  });
});
