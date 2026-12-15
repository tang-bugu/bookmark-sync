import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder, freshState } from './helpers.mjs';

/**
 * Node-record validation and canonicalisation (PROTOCOL.md §4).
 * `normalizeNode` is the single gate every inbound record must pass, so these
 * assertions define exactly which records the bridge is willing to store.
 */

test('normalizeNode rejects null and values that are not objects', async (t) => {
  for (const bad of [null, undefined, 0, 1, '', 'node', true, false, NaN]) {
    await t.test(`rejects ${JSON.stringify(bad)}`, () => {
      assert.equal(BS.normalizeNode(bad), null);
    });
  }
});

test('normalizeNode rejects a record with no usable id', async (t) => {
  const cases = {
    'missing id': { kind: 'node', parentId: 'root:toolbar', type: 'folder' },
    'empty id': { id: '', kind: 'node', parentId: 'root:toolbar', type: 'folder' },
    'non-string id': { id: 1234, kind: 'node', parentId: 'root:toolbar', type: 'folder' },
    'null id': { id: null, kind: 'node', parentId: 'root:toolbar', type: 'folder' }
  };
  for (const [label, record] of Object.entries(cases)) {
    await t.test(`rejects ${label}`, () => {
      assert.equal(BS.normalizeNode(record), null);
    });
  }
});

test('normalizeNode rejects a bookmark whose url is empty or absent', async (t) => {
  const base = { id: 'b1', kind: 'node', parentId: 'root:toolbar', title: 'x' };
  const cases = {
    'absent url': { ...base, type: 'bookmark' },
    'empty-string url': { ...base, type: 'bookmark', url: '' },
    'null url': { ...base, type: 'bookmark', url: null }
  };
  for (const [label, record] of Object.entries(cases)) {
    await t.test(`rejects ${label}`, () => {
      assert.equal(BS.normalizeNode(record), null);
    });
  }
});

test('normalizeNode accepts a folder with a null url and keeps it', () => {
  const n = BS.normalizeNode({ id: 'f1', kind: 'node', parentId: 'root:other', type: 'folder', url: null });
  assert.ok(n);
  assert.equal(n.type, 'folder');
  assert.equal(n.url, null);
});

test('normalizeNode rejects a node with no parentId', async (t) => {
  const cases = {
    'absent parentId': { id: 'n1', kind: 'node', type: 'folder', title: 'x' },
    'empty parentId': { id: 'n1', kind: 'node', type: 'folder', title: 'x', parentId: '' },
    'null parentId': { id: 'n1', kind: 'node', type: 'folder', title: 'x', parentId: null },
    'numeric parentId': { id: 'n1', kind: 'node', type: 'folder', title: 'x', parentId: 4 }
  };
  for (const [label, record] of Object.entries(cases)) {
    await t.test(`rejects ${label}`, () => {
      assert.equal(BS.normalizeNode(record), null);
    });
  }
});

test('normalizeNode rejects a node that claims to be its own parent', () => {
  const record = { id: 'self', kind: 'node', type: 'folder', parentId: 'self', title: 'ouroboros' };
  assert.equal(BS.normalizeNode(record), null);
});

test('normalizeNode coerces a root record to type folder even when it claims to be a bookmark', () => {
  // A root is a container by definition; the `type` field is not advisory.
  const n = BS.normalizeNode({
    id: 'root:toolbar',
    kind: 'root',
    role: 'toolbar',
    type: 'bookmark',
    url: 'https://should-be-ignored/',
    title: 'Bar'
  });
  assert.ok(n);
  assert.equal(n.kind, 'root');
  assert.equal(n.type, 'folder');
  assert.equal(n.url, null);
  assert.equal(n.parentId, null);
});

test('normalizeNode clamps a non-numeric pos to zero but keeps negative and fractional positions', async (t) => {
  const record = (pos) => ({ id: 'p', kind: 'node', parentId: 'root:toolbar', type: 'folder', pos });

  await t.test('NaN becomes 0', () => {
    assert.equal(BS.normalizeNode(record(NaN)).pos, 0);
  });
  await t.test('a string becomes 0', () => {
    assert.equal(BS.normalizeNode(record('7')).pos, 0);
  });
  await t.test('Infinity becomes 0', () => {
    assert.equal(BS.normalizeNode(record(Infinity)).pos, 0);
  });
  await t.test('absent becomes 0', () => {
    assert.equal(BS.normalizeNode({ id: 'p', kind: 'node', type: 'folder', parentId: 'root:toolbar' }).pos, 0);
  });
  await t.test('a negative position is preserved', () => {
    assert.equal(BS.normalizeNode(record(-3.5)).pos, -3.5);
  });
  await t.test('a fractional midpoint is preserved exactly', () => {
    assert.equal(BS.normalizeNode(record(1.5)).pos, 1.5);
  });
  await t.test('zero survives', () => {
    assert.equal(BS.normalizeNode(record(0)).pos, 0);
  });
});

test('normalizeNode treats only the literal boolean true as deleted', async (t) => {
  const record = (deleted) => ({ id: 'd', kind: 'node', parentId: 'root:toolbar', type: 'folder', deleted });

  await t.test('true stays true', () => {
    assert.equal(BS.normalizeNode(record(true)).deleted, true);
  });
  for (const [label, value] of Object.entries({
    'absent': undefined,
    'false': false,
    'the string "true"': 'true',
    'the number 1': 1,
    'null': null,
    'an object': {}
  })) {
    await t.test(`${label} becomes false`, () => {
      assert.equal(BS.normalizeNode(record(value)).deleted, false);
    });
  }
});

test('normalizeNode fills in the optional fields with canonical defaults', () => {
  const n = BS.normalizeNode({ id: 'n1', kind: 'node', parentId: 'root:toolbar', type: 'folder' });
  assert.deepEqual(n, {
    id: 'n1',
    kind: 'node',
    role: null,
    type: 'folder',
    parentId: 'root:toolbar',
    title: '',
    url: null,
    pos: 0,
    mtime: 0,
    client: '',
    deleted: false
  });
});

test('normalizeNode keeps a non-string title and mtime out of the record rather than throwing', () => {
  const n = BS.normalizeNode({
    id: 'n1',
    kind: 'node',
    parentId: 'root:toolbar',
    type: 'folder',
    title: 99,
    mtime: 'yesterday',
    client: 7
  });
  assert.equal(n.title, '');
  assert.equal(n.mtime, 0);
  assert.equal(n.client, '');
});

test('normalizeNode does not mutate the record it was handed', () => {
  const raw = { id: 'n1', kind: 'node', parentId: 'root:toolbar', type: 'bookmark', url: 'https://a/' };
  const copy = { ...raw };
  BS.normalizeNode(raw);
  assert.deepEqual(raw, copy);
});

test('normalizeNode of roots comes back with a null parent and their role intact', () => {
  for (const role of BS.ROOT_ROLES) {
    const n = BS.normalizeNode({ id: BS.rootSyncId(role), kind: 'root', role, type: 'folder' });
    assert.equal(n.parentId, null, `${role} root must be parentless`);
    assert.equal(n.role, role);
    assert.equal(n.kind, 'root');
  }
});

test('normalizeNode discards an unknown role on a root record', () => {
  const n = BS.normalizeNode({ id: 'root:bogus', kind: 'root', role: 'bogus', type: 'folder' });
  assert.equal(n.role, null);
});

test('normalizeNode of a realistic bookmark keeps every field the protocol specifies', () => {
  const n = BS.normalizeNode(bm('8f14e45fceea167a5a36dedd4bea2543', BS.rootSyncId('toolbar'), 'Example', 'https://example.com/', T0, 'chrome-work', 1.5));
  assert.deepEqual(n, {
    id: '8f14e45fceea167a5a36dedd4bea2543',
    kind: 'node',
    role: null,
    type: 'bookmark',
    parentId: 'root:toolbar',
    title: 'Example',
    url: 'https://example.com/',
    pos: 1.5,
    mtime: T0,
    client: 'chrome-work',
    deleted: false
  });
});

test('normalizeNode round-trips a folder record unchanged through a second pass', () => {
  const raw = folder('f9', 'root:other', 'Reading', T0, 'firefox-home', 2);
  assert.deepEqual(BS.normalizeNode(BS.normalizeNode(raw)), BS.normalizeNode(raw));
});

test('a normalised record is a fresh object, so mutating it cannot touch the input', () => {
  const raw = bm('b1', 'root:toolbar', 'A', 'https://a/');
  const n = BS.normalizeNode(raw);
  n.title = 'changed';
  assert.equal(raw.title, 'A');
});

test('deserializeState ignores anything normalizeNode would reject', () => {
  const state = BS.deserializeState([
    null,
    42,
    {},
    { id: '' },
    { id: 'no-parent', kind: 'node', type: 'folder' },
    { id: 'no-url', kind: 'node', type: 'bookmark', parentId: 'root:toolbar' }
  ]);
  // Only the four seeded roots remain.
  assert.equal(state.size, BS.ROOT_ROLES.length);
});

test('deserializeState keeps a valid node alongside the roots', () => {
  const state = BS.deserializeState([bm('b1', 'root:toolbar', 'A', 'https://a/')]);
  assert.equal(state.size, BS.ROOT_ROLES.length + 1);
  assert.equal(state.get('b1').title, 'A');
});

test('freshState exposes exactly the four logical roots as folders', () => {
  const state = freshState();
  assert.equal(state.size, 4);
  for (const role of BS.ROOT_ROLES) {
    const root = state.get(BS.rootSyncId(role));
    assert.equal(root.kind, 'root');
    assert.equal(root.type, 'folder');
    assert.equal(root.parentId, null);
    assert.equal(root.deleted, false);
    assert.equal(root.role, role);
  }
});
