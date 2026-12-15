import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder, freshState } from './helpers.mjs';

/**
 * Applying inbound records to the authoritative store (PROTOCOL.md §5.2).
 * `mergeInto` is the only writer, and its return value is the exact set of
 * records the bridge will broadcast back out — so both its state effect and its
 * report are asserted here.
 */

test('an unknown record is inserted', () => {
  const state = freshState();
  const changed = BS.mergeInto(state, [bm('b1', 'root:toolbar', 'Example', 'https://example.com/')]);

  assert.deepEqual(changed.map((n) => n.id), ['b1']);
  assert.equal(state.get('b1').title, 'Example');
  assert.equal(state.get('b1').deleted, false);
});

test('several unknown records are inserted in one merge', () => {
  const state = freshState();
  const changed = BS.mergeInto(state, [
    bm('b1', 'root:toolbar', 'One', 'https://1/'),
    bm('b2', 'root:toolbar', 'Two', 'https://2/'),
    bm('b3', 'root:other', 'Three', 'https://3/')
  ]);

  assert.deepEqual(changed.map((n) => n.id).sort(), ['b1', 'b2', 'b3']);
  assert.equal(state.size, 4 + 3);
});

test('a root record is never inserted, whatever its id or kind', () => {
  // Roots are local containers; they exist in every browser already (§4.1).
  const state = freshState();
  const before = new Map([...state].map(([id, n]) => [id, { ...n }]));

  const changed = BS.mergeInto(state, [
    { id: 'root:new', kind: 'root', role: 'toolbar', type: 'folder', parentId: null, title: 'X', url: null, pos: 0, mtime: 5, client: 'a', deleted: false },
    { id: 'root:toolbar', kind: 'root', role: 'toolbar', type: 'folder', parentId: null, title: 'Renamed', url: null, pos: 0, mtime: 5, client: 'a', deleted: false }
  ]);

  assert.deepEqual(changed, []);
  assert.equal(state.size, 4);
  assert.deepEqual([...state], [...before]);
});

test('a record that loses on the stamp is discarded and not reported', () => {
  const state = freshState();
  const stored = bm('b1', 'root:toolbar', 'Newer title', 'https://new/', T0 + 100, 'chrome-a');
  BS.mergeInto(state, [stored]);

  const changed = BS.mergeInto(state, [bm('b1', 'root:toolbar', 'Older title', 'https://old/', T0, 'chrome-b')]);

  assert.deepEqual(changed, []);
  assert.equal(state.get('b1').title, 'Newer title');
});

test('a record that wins on the stamp overwrites the stored one and is reported', () => {
  const state = freshState();
  BS.mergeInto(state, [bm('b1', 'root:toolbar', 'Old title', 'https://old/', T0, 'chrome-a')]);

  const changed = BS.mergeInto(state, [bm('b1', 'root:toolbar', 'New title', 'https://new/', T0 + 1, 'chrome-b')]);

  assert.deepEqual(changed.map((n) => n.id), ['b1']);
  assert.equal(state.get('b1').title, 'New title');
  assert.equal(state.get('b1').url, 'https://new/');
  assert.equal(state.get('b1').mtime, T0 + 1);
  assert.equal(state.get('b1').client, 'chrome-b');
});

test('a move to another parent is applied when it wins', () => {
  const state = freshState();
  BS.mergeInto(state, [bm('b1', 'root:toolbar', 'A', 'https://a/', T0, 'chrome-a')]);

  const changed = BS.mergeInto(state, [bm('b1', 'root:other', 'A', 'https://a/', T0 + 10, 'chrome-a')]);

  assert.deepEqual(changed.map((n) => n.id), ['b1']);
  assert.equal(state.get('b1').parentId, 'root:other');
});

test('a losing rename does not disturb the store', () => {
  const state = freshState();
  BS.mergeInto(state, [bm('b1', 'root:toolbar', 'Kept', 'https://kept/', T0 + 50, 'chrome-a')]);
  const before = { ...state.get('b1') };

  BS.mergeInto(state, [bm('b1', 'root:other', 'Discarded', 'https://nope/', T0, 'zzz')]);

  assert.deepEqual({ ...state.get('b1') }, before);
});

test('identical content with a newer stamp adopts the stamp and reports no change', () => {
  // The anti-echo rule (§5.2 rule 3): a client that echoes our own record back
  // with a fresher stamp must not cause a rebroadcast, or two browsers ping-pong.
  const state = freshState();
  const original = bm('b1', 'root:toolbar', 'Same', 'https://same/', T0, 'chrome-a');
  BS.mergeInto(state, [original]);

  const changed = BS.mergeInto(state, [{ ...original, mtime: T0 + 500, client: 'firefox-home' }]);

  assert.deepEqual(changed, []);
  assert.equal(state.get('b1').mtime, T0 + 500, 'the newer stamp must be adopted anyway');
  assert.equal(state.get('b1').client, 'firefox-home');
  assert.equal(state.get('b1').title, 'Same');
});

test('identical content echoed back repeatedly stays quiet and keeps advancing the stamp', () => {
  const state = freshState();
  const original = bm('b1', 'root:toolbar', 'Same', 'https://same/', T0, 'chrome-a');
  BS.mergeInto(state, [original]);

  for (let i = 1; i <= 5; i++) {
    const changed = BS.mergeInto(state, [{ ...original, mtime: T0 + i * 100, client: `client-${i}` }]);
    assert.deepEqual(changed, [], `echo ${i} must not be reported`);
  }
  assert.equal(state.get('b1').mtime, T0 + 500);
});

test('identical content with an older stamp changes nothing at all', () => {
  const state = freshState();
  const original = bm('b1', 'root:toolbar', 'Same', 'https://same/', T0, 'chrome-b');
  BS.mergeInto(state, [original]);

  const changed = BS.mergeInto(state, [{ ...original, mtime: T0 - 100, client: 'chrome-a' }]);

  assert.deepEqual(changed, []);
  assert.equal(state.get('b1').mtime, T0, 'an older stamp must not be adopted');
  assert.equal(state.get('b1').client, 'chrome-b');
});

test('mergeInto returns exactly the changed records, not the whole batch', () => {
  const state = freshState();
  BS.mergeInto(state, [bm('keep', 'root:toolbar', 'Kept', 'https://kept/', T0 + 100, 'chrome-a')]);

  const changed = BS.mergeInto(state, [
    bm('keep', 'root:toolbar', 'Stale', 'https://stale/', T0, 'chrome-a'),   // loses
    bm('new1', 'root:toolbar', 'Fresh', 'https://fresh/', T0, 'chrome-a'),   // inserted
    bm('keep', 'root:toolbar', 'Stale again', 'https://stale/', T0 + 1, 'chrome-a') // still loses
  ]);

  assert.deepEqual(changed.map((n) => n.id), ['new1']);
});

test('a batch of records that all lose reports nothing', () => {
  const state = freshState();
  BS.mergeInto(state, [
    bm('a', 'root:toolbar', 'A', 'https://a/', T0 + 100),
    bm('b', 'root:toolbar', 'B', 'https://b/', T0 + 100)
  ]);

  const changed = BS.mergeInto(state, [
    bm('a', 'root:toolbar', 'A stale', 'https://a/', T0),
    bm('b', 'root:toolbar', 'B stale', 'https://b/', T0)
  ]);

  assert.deepEqual(changed, []);
});

test('records that fail normalization are skipped without aborting the batch', () => {
  const state = freshState();

  const changed = BS.mergeInto(state, [
    null,
    {},
    { id: '', kind: 'node', parentId: 'root:toolbar', type: 'folder' },
    { id: 'nourl', kind: 'node', parentId: 'root:toolbar', type: 'bookmark' },
    bm('good', 'root:toolbar', 'Good', 'https://good/')
  ]);

  assert.deepEqual(changed.map((n) => n.id), ['good']);
  assert.equal(state.size, 5);
});

test('re-applying the exact same batch is idempotent', () => {
  const state = freshState();
  const batch = [
    bm('b1', 'root:toolbar', 'One', 'https://1/'),
    bm('b2', 'root:toolbar', 'Two', 'https://2/'),
    folder('f1', 'root:other', 'Folder')
  ];

  const first = BS.mergeInto(state, batch);
  const second = BS.mergeInto(state, batch);

  assert.deepEqual(first.map((n) => n.id).sort(), ['b1', 'b2', 'f1']);
  assert.deepEqual(second, [], 'a repeated push must report zero changes');
  assert.equal(state.size, 4 + 3);
});

test('an empty batch is a no-op that reports nothing', () => {
  const state = freshState();
  assert.deepEqual(BS.mergeInto(state, []), []);
  assert.equal(state.size, 4);
});

test('a bookmark pointing at a parent that will never arrive is still stored', () => {
  // The engine stores orphans; reconciliation of dangling parents is the client's
  // job during a full push, not a reason to drop a record.
  const state = freshState();
  const changed = BS.mergeInto(state, [bm('b1', 'unknown-parent', 'Orphan', 'https://orphan/')]);
  assert.deepEqual(changed.map((n) => n.id), ['b1']);
  assert.equal(state.get('b1').parentId, 'unknown-parent');
});

/**
 * Cycle prevention (§5.2 rule 5). A reparent that would make a node its own
 * ancestor must be refused, because such a record would make the tree
 * unrenderable in every browser that receives it.
 */

test('a parent cannot be reparented under its own child', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('parent', 'root:toolbar', 'Parent'),
    folder('child', 'parent', 'Child')
  ]);

  const changed = BS.mergeInto(state, [folder('parent', 'child', 'Parent', T0 + 10, 'chrome-a')]);

  assert.deepEqual(changed, []);
  assert.equal(state.get('parent').parentId, 'root:toolbar', 'the illegal move must be refused');
  assert.equal(state.get('child').parentId, 'parent');
});

test('a node cannot be reparented under a deeper descendant', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('a', 'root:toolbar', 'A'),
    folder('b', 'a', 'B'),
    folder('c', 'b', 'C'),
    folder('d', 'c', 'D')
  ]);

  const changed = BS.mergeInto(state, [folder('a', 'd', 'A', T0 + 10, 'chrome-a')]);

  assert.deepEqual(changed, []);
  assert.equal(state.get('a').parentId, 'root:toolbar');
});

test('a node cannot be reparented under itself', () => {
  // normalizeNode rejects this outright, so it never even reaches adjudication.
  const state = freshState();
  BS.mergeInto(state, [folder('a', 'root:toolbar', 'A')]);

  const changed = BS.mergeInto(state, [folder('a', 'a', 'A', T0 + 10, 'chrome-a')]);

  assert.deepEqual(changed, []);
  assert.equal(state.get('a').parentId, 'root:toolbar');
});

test('a legitimate move to an unrelated folder still works', () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('a', 'root:toolbar', 'A'),
    folder('b', 'a', 'B'),
    folder('other', 'root:other', 'Other')
  ]);

  const changed = BS.mergeInto(state, [folder('b', 'other', 'B', T0 + 10, 'chrome-a')]);

  assert.deepEqual(changed.map((n) => n.id), ['b']);
  assert.equal(state.get('b').parentId, 'other');
});

test('a node id that names a logical root is refused rather than hijacking the root', () => {
  const state = freshState();
  const hijack = {
    id: 'root:toolbar',
    kind: 'node',
    role: null,
    type: 'bookmark',
    parentId: 'root:other',
    title: 'HIJACK',
    url: 'https://evil/',
    pos: 0,
    mtime: T0 + 999,
    client: 'chrome-b',
    deleted: false
  };

  const changed = BS.mergeInto(state, [hijack]);

  assert.deepEqual(changed, [], 'a record that merely claims kind:"node" under a root id must be rejected');
  assert.equal(state.get('root:toolbar').kind, 'root');
  assert.equal(state.get('root:toolbar').url, null);
});

test('a chain longer than 512 levels still cannot be turned into a cycle', () => {
  const state = freshState();
  const chain = [folder('d0', 'root:toolbar', 'd0')];
  for (let i = 1; i < 600; i++) chain.push(folder(`d${i}`, `d${i - 1}`, `d${i}`));
  BS.mergeInto(state, chain);

  // d599 is a descendant of d0 through 599 levels; reparenting d0 under it is a cycle.
  const changed = BS.mergeInto(state, [folder('d0', 'd599', 'd0', T0 + 10, 'chrome-a')]);

  assert.deepEqual(changed, [], 'depth must not excuse a cycle');
  assert.equal(state.get('d0').parentId, 'root:toolbar');
});
