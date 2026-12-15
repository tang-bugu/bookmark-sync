import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder, gone, freshState, localView } from './helpers.mjs';

/**
 * Computing what a client still needs (PROTOCOL.md §6). `diffForClient` compares
 * the authoritative state against a client's own view and returns the minimum
 * work: nodes to push into the browser and tombstones it should delete locally.
 */

/** A store holding one folder and two bookmarks. */
const populated = () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('f1', 'root:toolbar', 'Folder'),
    bm('b1', 'f1', 'One', 'https://1/'),
    bm('b2', 'f1', 'Two', 'https://2/')
  ]);
  return state;
};

test('a node the client has never seen appears in upserts', () => {
  const state = populated();
  const diff = BS.diffForClient(state, new Map());

  assert.deepEqual(diff.upserts.map((n) => n.id).sort(), ['b1', 'b2', 'f1']);
  assert.deepEqual(diff.deletes, []);
});

test('roots are never pushed to a client, even one with an empty view', () => {
  const diff = BS.diffForClient(freshState(), new Map());
  assert.deepEqual(diff.upserts, []);
  assert.deepEqual(diff.deletes, []);
});

test('a client whose view matches the store gets an empty diff', () => {
  const state = populated();
  const view = localView([folder('f1', 'root:toolbar', 'Folder'), bm('b1', 'f1', 'One', 'https://1/'), bm('b2', 'f1', 'Two', 'https://2/')]);

  const diff = BS.diffForClient(state, view);

  assert.deepEqual(diff.upserts, []);
  assert.deepEqual(diff.deletes, []);
});

test('a client missing one node gets only that node', () => {
  const state = populated();
  const view = localView([folder('f1', 'root:toolbar', 'Folder'), bm('b1', 'f1', 'One', 'https://1/')]);

  const diff = BS.diffForClient(state, view);

  assert.deepEqual(diff.upserts.map((n) => n.id), ['b2']);
  assert.deepEqual(diff.deletes, []);
});

test('newer server content produces an upsert', () => {
  const state = populated();
  // The client still holds the pre-rename copy.
  const stale = localView([
    folder('f1', 'root:toolbar', 'Folder'),
    bm('b1', 'f1', 'Old title', 'https://1/', T0 - 10, 'chrome-a'),
    bm('b2', 'f1', 'Two', 'https://2/', T0, 'chrome-a')
  ]);
  BS.mergeInto(state, [bm('b1', 'f1', 'New title', 'https://1/', T0 + 10, 'chrome-b')]);

  const diff = BS.diffForClient(state, stale);

  assert.deepEqual(diff.upserts.map((n) => n.id), ['b1']);
  assert.equal(diff.upserts[0].title, 'New title');
});

test('a client holding newer local content is not sent an older record back', () => {
  const state = populated();
  const ahead = localView([
    folder('f1', 'root:toolbar', 'Folder'),
    bm('b1', 'f1', 'Client title', 'https://1/', T0 + 999, 'chrome-z'),
    bm('b2', 'f1', 'Two', 'https://2/')
  ]);

  const diff = BS.diffForClient(state, ahead);

  assert.deepEqual(diff.upserts, [], 'the client already has the winner');
  assert.deepEqual(diff.deletes, []);
});

test('a node tombstoned on the server that the client still has live produces a delete', () => {
  const state = populated();
  BS.tombstoneSubtree(state, 'b1', { mtime: T0 + 10, client: 'chrome-a' });
  const view = localView([folder('f1', 'root:toolbar', 'Folder'), bm('b1', 'f1', 'One', 'https://1/'), bm('b2', 'f1', 'Two', 'https://2/')]);

  const diff = BS.diffForClient(state, view);

  assert.deepEqual(diff.deletes, ['b1']);
  assert.deepEqual(diff.upserts, []);
});

test('a tombstoned node the client has never seen produces no upsert and no delete', () => {
  // Nothing to do: the client cannot delete what it does not have, and pushing
  // the tombstone would only teach it a node it must then forget.
  const state = populated();
  BS.tombstoneSubtree(state, 'b1', { mtime: T0 + 10, client: 'chrome-a' });

  const diff = BS.diffForClient(state, new Map());

  assert.deepEqual(diff.deletes, []);
  assert.deepEqual(diff.upserts.map((n) => n.id).sort(), ['b2', 'f1'], 'b1 must not be pushed');
});

test('a server tombstone for a client that already deleted locally is silent', () => {
  const state = populated();
  BS.tombstoneSubtree(state, 'b1', { mtime: T0 + 10, client: 'chrome-a' });
  const view = localView([
    folder('f1', 'root:toolbar', 'Folder'),
    gone(bm('b1', 'f1', 'One', 'https://1/'), T0 + 10, 'chrome-a'),
    bm('b2', 'f1', 'Two', 'https://2/')
  ]);

  const diff = BS.diffForClient(state, view);

  assert.deepEqual(diff.deletes, []);
  assert.deepEqual(diff.upserts, []);
});

test('a live server record is upserted to a client that deleted it locally', () => {
  // Resurrection: the server copy won the adjudication, so the browser must undo
  // its local delete.
  const state = populated();
  const view = localView([
    folder('f1', 'root:toolbar', 'Folder'),
    gone(bm('b1', 'f1', 'One', 'https://1/'), T0 - 10, 'chrome-a'),
    bm('b2', 'f1', 'Two', 'https://2/')
  ]);

  const diff = BS.diffForClient(state, view);

  assert.deepEqual(diff.upserts.map((n) => n.id), ['b1']);
  assert.equal(diff.upserts[0].deleted, false);
});

test('a subtree delete produces one delete per node the client holds', () => {
  const state = populated();
  BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });
  const view = localView([folder('f1', 'root:toolbar', 'Folder'), bm('b1', 'f1', 'One', 'https://1/'), bm('b2', 'f1', 'Two', 'https://2/')]);

  const diff = BS.diffForClient(state, view);

  assert.deepEqual([...diff.deletes].sort(), ['b1', 'b2', 'f1']);
  assert.deepEqual(diff.upserts, []);
});

test('the diff never reports a record as both an upsert and a delete', () => {
  const state = populated();
  BS.tombstoneSubtree(state, 'f1', { mtime: T0 + 10, client: 'chrome-a' });
  const view = localView([folder('f1', 'root:toolbar', 'Folder'), bm('b1', 'f1', 'One', 'https://1/')]);

  const diff = BS.diffForClient(state, view);
  const overlap = diff.upserts.map((n) => n.id).filter((id) => diff.deletes.includes(id));

  assert.deepEqual(overlap, []);
});

test('an empty store and an empty client produce an empty diff', () => {
  const diff = BS.diffForClient(freshState(), new Map());
  assert.deepEqual(diff.upserts, []);
  assert.deepEqual(diff.deletes, []);
});

test('the diff shape carries upserts and deletes, and no creates key', () => {
  // PROTOCOL.md §6 documents {deletes, upserts}; the JSDoc in merge-core.js also
  // mentions `creates`, which the implementation never emits. Clients that branch
  // on `creates` would silently do nothing.
  const diff = BS.diffForClient(populated(), new Map());

  assert.deepEqual(Object.keys(diff).sort(), ['deletes', 'upserts']);
  assert.ok(Array.isArray(diff.upserts));
  assert.ok(Array.isArray(diff.deletes));
});

test('diffForClient does not mutate the store or the client view', () => {
  const state = populated();
  const view = localView([folder('f1', 'root:toolbar', 'Folder')]);
  const storeBefore = new Map([...state].map(([id, n]) => [id, { ...n }]));
  const viewBefore = new Map([...view].map(([id, n]) => [id, { ...n }]));

  BS.diffForClient(state, view);

  assert.deepEqual([...state].map(([id, n]) => [id, { ...n }]), [...storeBefore]);
  assert.deepEqual([...view].map(([id, n]) => [id, { ...n }]), [...viewBefore]);
});

test('upserts are the live store records, so a caller must serialise before handing them on', () => {
  // Characterising the real contract rather than an ideal one: the upsert array
  // holds the very objects in the state Map. Harmless for the bridge, which
  // JSON-encodes the diff straight onto the wire, but it means a caller that
  // writes to an upsert is writing to the authority. Documented here so the
  // aliasing is a known property, not a surprise.
  const state = populated();
  const diff = BS.diffForClient(state, new Map());

  assert.equal(diff.upserts.find((n) => n.id === 'f1'), state.get('f1'));
});
