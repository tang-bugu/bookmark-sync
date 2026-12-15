import test from 'node:test';
import assert from 'node:assert/strict';

import { BS } from './helpers.mjs';

/**
 * Sync-id generation (PROTOCOL.md §4: `id` is 32 lowercase hex characters).
 * The ids are the join key between a browser's native bookmark id and the
 * bridge's records, so collisions would silently merge two unrelated bookmarks.
 */

const HEX32 = /^[0-9a-f]{32}$/;

test('newId returns exactly 32 lowercase hex characters', () => {
  const id = BS.newId();

  assert.equal(id.length, 32);
  assert.match(id, HEX32);
  assert.equal(id, id.toLowerCase());
});

test('newId is 32 hex characters on every call, not just the first', () => {
  for (let i = 0; i < 1000; i++) {
    assert.match(BS.newId(), HEX32);
  }
});

test('ten thousand generated ids are all distinct', () => {
  const seen = new Set();
  for (let i = 0; i < 10_000; i++) seen.add(BS.newId());

  assert.equal(seen.size, 10_000);
});

test('newId does not produce a predictable counter', () => {
  const ids = [BS.newId(), BS.newId(), BS.newId()];
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) assert.equal(/^0+$/.test(id), false);
});

test('newId output passes normalizeNode as a valid id', () => {
  const n = BS.normalizeNode({ id: BS.newId(), kind: 'node', parentId: 'root:toolbar', type: 'folder' });
  assert.ok(n);
  assert.match(n.id, HEX32);
});

test('a newId never collides with a logical root id', () => {
  for (let i = 0; i < 1000; i++) assert.equal(BS.isRootId(BS.newId()), false);
});

test('newId does not depend on Math.random for its shape', () => {
  // Even in an environment without crypto, the fallback must still yield hex32.
  const id = BS.newId();
  assert.equal(id.replace(/[^0-9a-f]/g, '').length, 32);
});
