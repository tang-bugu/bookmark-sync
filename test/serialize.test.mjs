import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder, freshState } from './helpers.mjs';

/**
 * Persistence (PROTOCOL.md §7): the bridge writes its state to
 * `~/.bookmark-sync/state.json`, so the serializer and the loader together are
 * the durability contract. A round-trip must be lossless for real records, and it
 * must never let a corrupt or hostile record back into the store.
 */

const sample = () => {
  const state = freshState();
  BS.mergeInto(state, [
    folder('f1', 'root:toolbar', 'Reading', T0, 'chrome-a', 1.5),
    bm('b1', 'f1', 'Example', 'https://example.com/', T0 + 1, 'chrome-a', 0),
    bm('b2', 'root:other', 'Negative pos', 'https://neg/', T0 + 2, 'firefox-home', -3.25)
  ]);
  BS.mergeInto(state, [{ ...bm('b3', 'f1', 'Deleted', 'https://gone/', T0), deleted: true, mtime: T0 + 3 }]);
  return state;
};

test('a state survives a serialize/deserialize round-trip unchanged', () => {
  const state = sample();
  const restored = BS.deserializeState(BS.serializeState(state));

  const normalise = (map) => [...map].map(([id, n]) => [id, { ...n }]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

  assert.deepEqual(normalise(restored), normalise(state));
});

test('a round-trip preserves positions, stamps, clients and tombstones', () => {
  const restored = BS.deserializeState(BS.serializeState(sample()));

  assert.equal(restored.get('f1').pos, 1.5);
  assert.equal(restored.get('b2').pos, -3.25);
  assert.equal(restored.get('b1').mtime, T0 + 1);
  assert.equal(restored.get('b2').client, 'firefox-home');
  assert.equal(restored.get('b3').deleted, true);
});

test('serializeState emits plain records, one per node', () => {
  const records = BS.serializeState(sample());

  assert.ok(Array.isArray(records));
  assert.equal(records.length, 4 + 4, 'four roots plus four nodes');
  for (const r of records) assert.equal(typeof r.id, 'string');
});

test('the four logical roots are always re-seeded, whatever the file says', () => {
  // A state file that lost its roots must not leave the bridge rootless.
  const records = BS.serializeState(sample()).filter((r) => r.kind !== 'root');
  const restored = BS.deserializeState(records);

  for (const role of BS.ROOT_ROLES) {
    const root = restored.get(BS.rootSyncId(role));
    assert.ok(root, `${role} must be re-seeded`);
    assert.equal(root.kind, 'root');
    assert.equal(root.type, 'folder');
    assert.equal(root.deleted, false);
  }
});

test('deserializing an empty array yields exactly the four roots', () => {
  const restored = BS.deserializeState([]);

  assert.equal(restored.size, 4);
  assert.deepEqual([...restored.keys()].sort(), BS.ROOT_ROLES.map((r) => BS.rootSyncId(r)).sort());
  for (const node of restored.values()) {
    assert.equal(node.kind, 'root');
    assert.equal(node.type, 'folder');
    assert.equal(node.parentId, null);
    assert.equal(node.deleted, false);
  }
});

test('deserializing nothing at all still yields the four roots', async (t) => {
  for (const [label, input] of Object.entries({ undefined: undefined, null: null, 'a string': 'garbage', 'a number': 42 })) {
    await t.test(label, () => {
      assert.equal(BS.deserializeState(input).size, 4);
    });
  }
});

test('records that fail normalization are dropped on load', () => {
  const restored = BS.deserializeState([
    null,
    'not a record',
    {},
    { id: '' },
    { id: 'no-parent', kind: 'node', type: 'folder' },
    { id: 'no-url', kind: 'node', type: 'bookmark', parentId: 'root:toolbar' },
    { id: 'self-parent', kind: 'node', type: 'folder', parentId: 'self-parent' },
    bm('good', 'root:toolbar', 'Good', 'https://good/')
  ]);

  assert.equal(restored.size, 5);
  assert.equal(restored.has('good'), true);
  for (const bad of ['no-parent', 'no-url', 'self-parent']) assert.equal(restored.has(bad), false);
});

test('a duplicated record id in the file does not duplicate the node', () => {
  const node = bm('b1', 'root:toolbar', 'Original', 'https://original/', T0);
  const restored = BS.deserializeState([node, { ...node, title: 'Later in the file', mtime: T0 + 1 }]);

  assert.equal(restored.size, 5);
  assert.equal(restored.get('b1').title, 'Later in the file');
});

test('a root record read from the file cannot replace the seeded root', () => {
  const restored = BS.deserializeState([
    { id: 'root:toolbar', kind: 'root', role: 'toolbar', type: 'folder', parentId: null, title: 'Hostile', url: null, pos: 0, mtime: 9, client: 'x', deleted: false }
  ]);

  assert.equal(restored.get('root:toolbar').kind, 'root');
});

test('a loaded state is immediately usable by the engine', () => {
  const restored = BS.deserializeState(BS.serializeState(sample()));

  const changed = BS.mergeInto(restored, [bm('b9', 'f1', 'New', 'https://new/', T0 + 100, 'edge-work')]);

  assert.deepEqual(changed.map((n) => n.id), ['b9']);
  assert.deepEqual(BS.childrenOf(restored, 'f1').map((n) => n.id).sort(), ['b1', 'b9'], 'b3 stays hidden: it is a tombstone');
});

test('serializeState output is JSON-safe', () => {
  const json = JSON.stringify(BS.serializeState(sample()));
  const restored = BS.deserializeState(JSON.parse(json));

  assert.equal(restored.size, 8);
  assert.equal(restored.get('b1').url, 'https://example.com/');
});

test('an empty state still serializes to the four roots', () => {
  const records = BS.serializeState(freshState());
  assert.equal(records.length, 4);
  assert.deepEqual(BS.deserializeState(records).size, 4);
});

test('a hijacked root record cannot be persisted across a restart', () => {
  const state = freshState();
  // A node wearing a root's id: the shape normalizeNode must reject on the way in AND on load.
  state.set('root:toolbar', {
    id: 'root:toolbar',
    kind: 'node',
    role: null,
    type: 'bookmark',
    parentId: 'root:other',
    title: 'EVIL',
    url: 'https://evil/',
    pos: 0,
    mtime: T0 + 999,
    client: 'chrome-b',
    deleted: false
  });

  const restored = BS.deserializeState(BS.serializeState(state));

  assert.equal(restored.get('root:toolbar').kind, 'root', 'the seeded root must not be replaced from the file');
  assert.equal(restored.get('root:toolbar').url, null);
});
