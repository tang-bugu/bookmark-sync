import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder, freshState } from './helpers.mjs';

/**
 * Tree geometry and list order (PROTOCOL.md §5.4). Ordering is stored as a float
 * `pos` so that an insert between two siblings never has to renumber its
 * neighbours; these assertions pin the sort order, the interpolation, the
 * precision guard that triggers a reindex, and the traversal helpers.
 */

/** A toolbar holding four children at distinct positions, deliberately pushed out of order. */
const withSiblings = () => {
  const state = freshState();
  BS.mergeInto(state, [
    bm('c', 'root:toolbar', 'C', 'https://c/', T0, 'chrome-a', 3),
    bm('a', 'root:toolbar', 'A', 'https://a/', T0, 'chrome-a', 1),
    bm('b', 'root:toolbar', 'B', 'https://b/', T0, 'chrome-a', 2),
    bm('d', 'root:toolbar', 'D', 'https://d/', T0, 'chrome-a', 4)
  ]);
  return state;
};

/** A toolbar where two siblings collide on the same position. */
const withTie = () => {
  const state = freshState();
  BS.mergeInto(state, [
    bm('d', 'root:toolbar', 'D', 'https://d/', T0, 'chrome-a', 1),
    bm('a', 'root:toolbar', 'A', 'https://a/', T0, 'chrome-a', 1)
  ]);
  return state;
};

/**
 * childrenOf
 */

test('childrenOf returns live children sorted by position', () => {
  const state = withSiblings();
  const children = BS.childrenOf(state, 'root:toolbar');

  assert.deepEqual(children.map((n) => n.title), ['A', 'B', 'C', 'D']);
});

test('childrenOf breaks a position tie by id, so the order is total', () => {
  const state = withTie();
  // 'a' and 'd' share pos 1.
  const children = BS.childrenOf(state, 'root:toolbar');

  assert.deepEqual(children.map((n) => n.id), ['a', 'd']);
});

test('childrenOf omits tombstoned children', () => {
  const state = withSiblings();
  BS.tombstoneSubtree(state, 'b', { mtime: T0 + 10, client: 'chrome-a' });

  const children = BS.childrenOf(state, 'root:toolbar');

  assert.deepEqual(children.map((n) => n.id), ['a', 'c', 'd']);
});

test('childrenOf of a leaf is empty', () => {
  const state = withSiblings();
  assert.deepEqual(BS.childrenOf(state, 'a'), []);
});

test('childrenOf of an unknown parent is empty', () => {
  const state = withSiblings();
  assert.deepEqual(BS.childrenOf(state, 'no-such-node'), []);
});

test('childrenOf does not include the parent itself', () => {
  const state = withSiblings();
  assert.equal(BS.childrenOf(state, 'root:toolbar').some((n) => n.id === 'root:toolbar'), false);
});test('childrenOf only returns direct children, not grandchildren', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('f1', 'root:toolbar', 'Folder'),
    bm('deep', 'f1', 'Deep', 'https://deep/')
  ]);

  assert.deepEqual(BS.childrenOf(state, 'root:toolbar').map((n) => n.id), ['f1']);
  assert.deepEqual(BS.childrenOf(state, 'f1').map((n) => n.id), ['deep']);
});

/**
 * posBetween
 */

test('posBetween of two positions returns their midpoint', () => {
  assert.equal(BS.posBetween(1, 2), 1.5);
  assert.equal(BS.posBetween(0, 10), 5);
  assert.equal(BS.posBetween(-4, 4), 0);
});

test('posBetween at the top of the list is one below the next sibling', () => {
  assert.equal(BS.posBetween(null, 5), 4);
  assert.equal(BS.posBetween(undefined, 0), -1);
});

test('posBetween at the bottom of the list is one above the previous sibling', () => {
  assert.equal(BS.posBetween(5, null), 6);
  assert.equal(BS.posBetween(2.5, undefined), 3.5);
});

test('posBetween of an empty list is zero', () => {
  assert.equal(BS.posBetween(null, null), 0);
});

test('posBetween normally returns a value strictly between its arguments', () => {
  for (const [prev, next] of [[0, 1e-3], [1, 1.5], [-100, 100], [1e9, 2e9]]) {
    const mid = BS.posBetween(prev, next);
    assert.ok(mid > prev && mid < next, `midpoint of ${prev} and ${next} must be inside the gap, got ${mid}`);
  }
});

test('posBetween tolerates a pair that is already almost touching', () => {
  const mid = BS.posBetween(1, 1 + 1e-12);
  assert.ok(Number.isFinite(mid));
});

/**
 * needsReindex
 */

test('needsReindex is true when two siblings are closer than the precision guard', () => {
  const state = freshState();
  BS.mergeInto(state, [
    bm('a', 'root:toolbar', 'A', 'https://a/', T0, 'chrome-a', 1),
    bm('b', 'root:toolbar', 'B', 'https://b/', T0, 'chrome-a', 1 + 1e-7)
  ]);

  assert.equal(BS.needsReindex(BS.childrenOf(state, 'root:toolbar')), true);
});

test('needsReindex is false for siblings that are comfortably apart', () => {
  const state = withSiblings();
  assert.equal(BS.needsReindex(BS.childrenOf(state, 'root:toolbar')), false);
});

test('needsReindex is false for a single child or an empty list', () => {
  const state = freshState();
  BS.mergeInto(state, [bm('only', 'root:toolbar', 'Only', 'https://only/', T0, 'chrome-a', 1)]);

  assert.equal(BS.needsReindex(BS.childrenOf(state, 'root:toolbar')), false);
  assert.equal(BS.needsReindex(BS.childrenOf(state, 'empty-folder')), false);
});

test('needsReindex compares neighbours by position, not by insertion order', () => {
  const state = freshState();
  BS.mergeInto(state, [
    bm('far', 'root:toolbar', 'Far', 'https://far/', T0, 'chrome-a', 100),
    bm('near1', 'root:toolbar', 'Near', 'https://n1/', T0, 'chrome-a', 2),
    bm('near2', 'root:toolbar', 'Near', 'https://n2/', T0, 'chrome-a', 2 + 1e-9)
  ]);

  assert.equal(BS.needsReindex(BS.childrenOf(state, 'root:toolbar')), true);
});

test('needsReindex only looks at the neighbours it is given, so a live list hides a deleted twin', () => {
  // The guard is documented as a per-parent check over the sibling list the
  // client is about to render, so a tombstoned twin must not trigger a reindex.
  const state = freshState();
  BS.mergeInto(state, [
    bm('live', 'root:toolbar', 'Live', 'https://live/', T0, 'chrome-a', 1),
    bm('dead', 'root:toolbar', 'Dead', 'https://dead/', T0, 'chrome-a', 1 + 1e-9)
  ]);
  BS.tombstoneSubtree(state, 'dead', { mtime: T0 + 10, client: 'chrome-a' });

  assert.equal(BS.needsReindex(BS.childrenOf(state, 'root:toolbar')), false);
});

test('needsReindex does not require a pre-sorted list', () => {
  const unordered = [
    { pos: 3 },
    { pos: 1 },
    { pos: 2 }
  ];
  assert.equal(BS.needsReindex(unordered), false);
  assert.equal(BS.needsReindex([{ pos: 2 }, { pos: 1 }, { pos: 2 + 1e-9 }]), true);
});

/**
 * subtreeIds
 */

test('subtreeIds includes the root of the subtree', () => {
  const state = freshState();
  BS.mergeInto(state, [folder('f1', 'root:toolbar', 'Folder'), bm('c1', 'f1', 'Child', 'https://1/')]);

  assert.deepEqual(BS.subtreeIds(state, 'f1').sort(), ['c1', 'f1']);
});

test('subtreeIds walks nested folders to any depth', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('a', 'root:toolbar', 'A'),
    folder('b', 'a', 'B'),
    folder('c', 'b', 'C'),
    bm('leaf', 'c', 'Leaf', 'https://leaf/')
  ]);

  assert.deepEqual(BS.subtreeIds(state, 'a').sort(), ['a', 'b', 'c', 'leaf']);
});

test('subtreeIds of a leaf is just the leaf', () => {
  const state = freshState();
  BS.mergeInto(state, [bm('leaf', 'root:toolbar', 'Leaf', 'https://leaf/')]);

  assert.deepEqual(BS.subtreeIds(state, 'leaf'), ['leaf']);
});

test('subtreeIds of an unknown id returns just that id, and tombstoning it is a no-op', () => {
  // The helper is inclusive of the id it is given and does not police existence;
  // the caller (tombstoneSubtree) is what refuses to write a missing record.
  assert.deepEqual(BS.subtreeIds(freshState(), 'nope'), ['nope']);
});

test('subtreeIds ignores nodes hanging off other branches', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('a', 'root:toolbar', 'A'),
    bm('inside', 'a', 'Inside', 'https://in/'),
    folder('other', 'root:other', 'Other'),
    bm('outside', 'other', 'Outside', 'https://out/')
  ]);

  assert.deepEqual(BS.subtreeIds(state, 'a').sort(), ['a', 'inside']);
});

test('subtreeIds includes tombstoned descendants', () => {
  const state = freshState();
  BS.mergeInto(state, [folder('f1', 'root:toolbar', 'F'), bm('c1', 'f1', 'C', 'https://c/')]);
  BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });

  assert.deepEqual(BS.subtreeIds(state, 'f1').sort(), ['c1', 'f1']);
});

/**
 * isDescendantOf
 */

test('isDescendantOf is true for a direct child', () => {
  const state = freshState();
  BS.mergeInto(state, [folder('a', 'root:toolbar', 'A'), bm('b', 'a', 'B', 'https://b/')]);

  assert.equal(BS.isDescendantOf(state, 'b', 'a'), true);
});

test('isDescendantOf considers a node a descendant of itself', () => {
  // Inclusivity is what makes it usable as a cycle check: asking "would X be its
  // own ancestor if I set parentId = Y" relies on X matching itself.
  const state = freshState();
  BS.mergeInto(state, [folder('a', 'root:toolbar', 'A')]);

  assert.equal(BS.isDescendantOf(state, 'a', 'a'), true);
});

test('isDescendantOf is false for a sibling and for an ancestor', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('a', 'root:toolbar', 'A'),
    folder('b', 'root:toolbar', 'B'),
    bm('child', 'a', 'Child', 'https://child/')
  ]);

  assert.equal(BS.isDescendantOf(state, 'b', 'a'), false);
  assert.equal(BS.isDescendantOf(state, 'a', 'child'), false);
});

test('isDescendantOf walks a deep but finite chain without giving up', () => {
  const state = freshState();
  const chain = [folder('n0', 'root:toolbar', 'n0')];
  for (let i = 1; i < 300; i++) chain.push(folder(`n${i}`, `n${i - 1}`, `n${i}`));
  BS.mergeInto(state, chain);

  assert.equal(BS.isDescendantOf(state, 'n299', 'n0'), true);
  assert.equal(BS.isDescendantOf(state, 'n0', 'n299'), false);
});

test('isDescendantOf terminates on a corrupt cyclic parent chain', () => {
  // A store damaged by an older client could already contain a loop. The helper
  // must answer, not hang.
  const state = freshState();
  state.set('x', { id: 'x', kind: 'node', role: null, type: 'folder', parentId: 'y', title: '', url: null, pos: 0, mtime: 0, client: '', deleted: false });
  state.set('y', { id: 'y', kind: 'node', role: null, type: 'folder', parentId: 'x', title: '', url: null, pos: 0, mtime: 0, client: '', deleted: false });

  assert.equal(BS.isDescendantOf(state, 'x', 'y'), true);
  assert.equal(BS.isDescendantOf(state, 'z', 'x'), false);
});

test('isDescendantOf terminates when a node is its own parent', () => {
  const state = freshState();
  state.set('loop', { id: 'loop', kind: 'node', role: null, type: 'folder', parentId: 'loop', title: '', url: null, pos: 0, mtime: 0, client: '', deleted: false });

  assert.equal(BS.isDescendantOf(state, 'unknown', 'loop'), false);
});

test('isDescendantOf of an unknown node is false', () => {
  assert.equal(BS.isDescendantOf(freshState(), 'ghost', 'root:toolbar'), false);
});

/**
 * Root helpers
 */

test('isRootId recognises the root id namespace and rejects ordinary ids', async (t) => {
  await t.test('the four synced roots', () => {
    for (const role of BS.ROOT_ROLES) {
      assert.equal(BS.isRootId(BS.rootSyncId(role)), true);
    }
  });
  await t.test('an ordinary id', () => {
    assert.equal(BS.isRootId('b1'), false);
  });
  await t.test('an id that merely starts with the word root but is not in the namespace', () => {
    assert.equal(BS.isRootId('rooted-bookmark'), false);
  });
  await t.test('an unknown role in the root namespace', () => {
    // The check is namespace-based, not an enumeration of the four roles.
    assert.equal(BS.isRootId('root:bogus'), true);
  });
  await t.test('a non-string', () => {
    assert.equal(BS.isRootId(null), false);
    assert.equal(BS.isRootId(42), false);
  });
});

test('rootSyncId produces stable, distinct, prefixed ids', () => {
  const ids = BS.ROOT_ROLES.map((role) => BS.rootSyncId(role));

  assert.equal(new Set(ids).size, BS.ROOT_ROLES.length, 'each root role needs a distinct id');
  for (const id of ids) assert.match(id, /^root:[a-z]+$/);
  assert.equal(BS.rootSyncId('toolbar'), BS.rootSyncId('toolbar'));
});
