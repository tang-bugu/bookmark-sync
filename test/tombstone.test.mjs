import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder, gone, freshState } from './helpers.mjs';

/**
 * Deletion semantics (PROTOCOL.md §5.2 rule 4, §5.3). A delete is not a removal:
 * it writes `deleted: true` into the same last-writer-wins field set, and
 * deleting a folder stamps the whole subtree with one identical stamp so the
 * delete and the removals cannot be partially replayed.
 */

test('tombstoneSubtree stamps every node in the subtree with one identical stamp', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('f1', 'root:toolbar', 'Folder'),
    bm('c1', 'f1', 'Child one', 'https://1/'),
    bm('c2', 'f1', 'Child two', 'https://2/'),
    folder('g1', 'f1', 'Grandchild folder'),
    bm('g2', 'g1', 'Deep', 'https://deep/')
  ]);

  const changed = BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });

  assert.deepEqual(changed.map((n) => n.id).sort(), ['c1', 'c2', 'f1', 'g1', 'g2']);
  for (const id of ['f1', 'c1', 'c2', 'g1', 'g2']) {
    assert.equal(state.get(id).deleted, true, `${id} must be deleted`);
    assert.equal(state.get(id).mtime, T0 + 10, `${id} must share the parent stamp's mtime`);
    assert.equal(state.get(id).client, 'chrome-a', `${id} must share the parent stamp's client`);
  }
});

test('tombstoneSubtree leaves siblings and unrelated branches untouched', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('f1', 'root:toolbar', 'Doomed'),
    bm('c1', 'f1', 'Child', 'https://1/'),
    bm('other', 'root:toolbar', 'Survivor', 'https://2/'),
    folder('keep', 'root:other', 'Kept folder'),
    bm('kept-child', 'keep', 'Kept child', 'https://3/')
  ]);

  BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });

  for (const id of ['other', 'keep', 'kept-child']) {
    assert.equal(state.get(id).deleted, false, `${id} must survive`);
    assert.equal(state.get(id).mtime, T0, `${id} must keep its original stamp`);
  }
});

test('tombstoneSubtree keeps the position of each node so a restamp does not reshuffle the list', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('f1', 'root:toolbar', 'Folder'),
    bm('c1', 'f1', 'Child', 'https://1/', T0, 'chrome-a', 3.5)
  ]);

  BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });

  assert.equal(state.get('c1').pos, 3.5);
});

test('tombstoning an already deleted subtree re-stamps it and reports the nodes again', () => {
  const state = freshState();
  BS.mergeInto(state, [folder('f1', 'root:toolbar', 'Folder'), bm('c1', 'f1', 'Child', 'https://1/')]);

  const first = BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });
  const second = BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 20, client: 'chrome-a' });

  assert.deepEqual(first.map((n) => n.id).sort(), ['c1', 'f1']);
  assert.deepEqual(second.map((n) => n.id).sort(), ['c1', 'f1']);
  assert.equal(state.get('f1').mtime, T0 + 20);
  assert.equal(state.get('c1').mtime, T0 + 20);
});

test('tombstoning an unknown id is a no-op', () => {
  const state = freshState();
  assert.deepEqual(BS.tombstoneSubtree(state, 'nope', { mtime: T0, client: 'chrome-a' }), []);
  assert.equal(state.size, 4);
});

test('an older delete loses to a newer live record', () => {
  const state = freshState();
  const live = bm('b1', 'root:toolbar', 'Live', 'https://live/', T0 + 100, 'chrome-a');
  BS.mergeInto(state, [live]);

  const changed = BS.mergeInto(state, [gone(live, T0 + 50, 'chrome-b')]);

  assert.deepEqual(changed, [], 'the older delete must lose');
  assert.equal(state.get('b1').deleted, false);
});

test('a newer delete beats a live record', () => {
  const state = freshState();
  const live = bm('b1', 'root:toolbar', 'Live', 'https://live/', T0, 'chrome-a');
  BS.mergeInto(state, [live]);

  const changed = BS.mergeInto(state, [gone(live, T0 + 100, 'chrome-b')]);

  assert.deepEqual(changed.map((n) => n.id), ['b1']);
  assert.equal(state.get('b1').deleted, true);
  assert.equal(state.get('b1').mtime, T0 + 100);
});

test('a later re-creation with a newer mtime un-deletes the node', () => {
  // Last-writer-wins applies to `deleted` like any other field.
  const state = freshState();
  const node = bm('b1', 'root:toolbar', 'Bookmark', 'https://bookmark/', T0, 'chrome-a');
  BS.mergeInto(state, [node]);
  BS.mergeInto(state, [gone(node, T0 + 10, 'chrome-a')]);
  assert.equal(state.get('b1').deleted, true);

  const changed = BS.mergeInto(state, [{ ...node, mtime: T0 + 20, client: 'chrome-b', deleted: false }]);

  assert.deepEqual(changed.map((n) => n.id), ['b1']);
  assert.equal(state.get('b1').deleted, false);
  assert.equal(state.get('b1').title, 'Bookmark');
  assert.equal(state.get('b1').mtime, T0 + 20);
});

test('a re-creation older than the tombstone stays deleted', () => {
  const state = freshState();
  const node = bm('b1', 'root:toolbar', 'Bookmark', 'https://bookmark/', T0, 'chrome-a');
  BS.mergeInto(state, [node]);
  BS.mergeInto(state, [gone(node, T0 + 100, 'chrome-a')]);

  const changed = BS.mergeInto(state, [{ ...node, mtime: T0 + 50, client: 'chrome-b', deleted: false }]);

  assert.deepEqual(changed, []);
  assert.equal(state.get('b1').deleted, true);
});

test('a resurrected node can be resurrected in a different parent in place of a move', () => {
  const state = freshState();
  const node = bm('b1', 'root:toolbar', 'Bookmark', 'https://bookmark/', T0, 'chrome-a');
  BS.mergeInto(state, [node]);
  BS.mergeInto(state, [gone(node, T0 + 10, 'chrome-a')]);

  const changed = BS.mergeInto(state, [
    { ...node, parentId: 'root:other', mtime: T0 + 20, client: 'chrome-b', deleted: false }
  ]);

  assert.deepEqual(changed.map((n) => n.id), ['b1']);
  assert.equal(state.get('b1').deleted, false);
  assert.equal(state.get('b1').parentId, 'root:other');
});

test('deleting a child does not touch its parent', () => {
  const state = freshState();
  BS.mergeInto(state, [folder('f1', 'root:toolbar', 'Folder'), bm('c1', 'f1', 'Child', 'https://1/')]);

  BS.tombstoneSubtree(state, 'c1', { mtime: T0 + 10, client: 'chrome-a' });

  assert.equal(state.get('f1').deleted, false);
  assert.equal(state.get('c1').deleted, true);
});

test('a deleted folder keeps its children addressable so a later rename can target them', () => {
  // This is what makes the delete-then-rename race recoverable rather than
  // destructive: the child row still exists, so its later edit has something to
  // apply to.
  const state = freshState();
  BS.mergeInto(state, [folder('f1', 'root:toolbar', 'Folder'), bm('c1', 'f1', 'Child', 'https://1/')]);
  BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });

  assert.ok(state.has('c1'), 'the tombstoned child must still be present in the store');
  assert.equal(state.get('c1').parentId, 'f1');
});
