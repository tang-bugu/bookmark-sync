/**
 * Merge-engine tests. These load the exact bytes the browsers run (`merge-core.js`) into a vm
 * context — the same trick the service worker and the bridge's load-core.js use — so they test
 * production code rather than a copy of it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE = path.join(HERE, '..', 'extension', 'src', 'shared', 'merge-core.js');

function loadCore() {
  const ctx = { console, crypto: webcrypto };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(CORE, 'utf8'), ctx, { filename: 'merge-core.js' });
  return ctx.__BS;
}

const BS = loadCore();

const node = (over = {}) => ({
  id: over.id || BS.newId(),
  kind: 'node',
  type: 'bookmark',
  parentId: 'root:toolbar',
  title: 't',
  url: 'https://example.test/',
  pos: 0,
  mtime: 1000,
  client: 'c1',
  deleted: false,
  ...over
});

function stateWith(nodes) {
  const m = new Map();
  BS.rootNodes().forEach((r) => m.set(r.id, r));
  nodes.forEach((n) => m.set(n.id, n));
  return m;
}

test('normalizeNode accepts a well-formed bookmark and rejects a url-less one', () => {
  assert.ok(BS.normalizeNode(node()).id);
  assert.equal(BS.normalizeNode(node({ url: '' })), null, 'bookmark without url is invalid');
  assert.ok(BS.normalizeNode(node({ type: 'folder', url: null })), 'folder needs no url');
  assert.equal(BS.normalizeNode(null), null);
  assert.equal(BS.normalizeNode({ kind: 'node' }), null);
});

test('newId is 32 lowercase hex chars and unique', () => {
  const a = BS.newId();
  assert.match(a, /^[0-9a-f]{32}$/);
  const seen = new Set();
  for (let i = 0; i < 500; i++) seen.add(BS.newId());
  assert.equal(seen.size, 500);
});

test('newer mtime wins, older write is rejected', () => {
  const id = BS.newId();
  const old = node({ id, title: 'old', mtime: 1000 });
  const fresh = node({ id, title: 'fresh', mtime: 2000, client: 'c2' });

  const st = stateWith([old]);
  const changed = BS.mergeInto(st, [fresh]);
  assert.equal(st.get(id).title, 'fresh');
  assert.equal(changed.length, 1);

  // Now an older write arrives late: it must lose.
  const changed2 = BS.mergeInto(st, [node({ id, title: 'stale', mtime: 1500 })]);
  assert.equal(st.get(id).title, 'fresh', 'stale write must not win');
  assert.equal(changed2.length, 0);
});

test('equal mtime breaks the tie deterministically by client id', () => {
  const id = BS.newId();
  const st = stateWith([node({ id, title: 'a', mtime: 1000, client: 'aaa' })]);
  BS.mergeInto(st, [node({ id, title: 'b', mtime: 1000, client: 'zzz' })]);
  assert.equal(st.get(id).title, 'b', 'higher client id wins the tie');
  // Repeat in the other direction, same outcome.
  BS.mergeInto(st, [node({ id, title: 'a', mtime: 1000, client: 'aaa' })]);
  assert.equal(st.get(id).title, 'b');
});

test('identical write produces no broadcast (no echo loop)', () => {
  const n = node({ mtime: 1000 });
  const st = stateWith([n]);
  const changed = BS.mergeInto(st, [{ ...n, mtime: 2000 }]);
  assert.equal(changed.length, 0, 'same content with a newer stamp is a silent no-op');
});

test('pos never triggers a broadcast, so sibling inserts cannot ping-pong', () => {
  const id = BS.newId();
  const n = node({ id, pos: 0, mtime: 1000 });
  const st = stateWith([n]);
  const changed = BS.mergeInto(st, [{ ...n, pos: 7, mtime: 2000 }]);
  assert.equal(changed.length, 0);
});

test('deletion tombstones and diffForClient reports it as a delete', () => {
  const id = BS.newId();
  const live = node({ id, mtime: 1000 });
  const st = stateWith([live]);
  BS.mergeInto(st, [{ ...live, deleted: true, mtime: 2000 }]);
  assert.equal(st.get(id).deleted, true);

  const clientHas = new Map([['root:toolbar', st.get('root:toolbar')], [id, live]]);
  const diff = BS.diffForClient(st, clientHas);
  assert.ok(diff.deletes.includes(id), 'client must be told to delete it');
});

test('diffForClient sends unknown nodes as upserts and omits what the client already has', () => {
  const a = node({ id: BS.newId(), mtime: 1000 });
  const b = node({ id: BS.newId(), mtime: 1000, title: 'other' });
  const st = stateWith([a, b]);

  const onlyA = new Map([['root:toolbar', st.get('root:toolbar')], [a.id, a]]);
  const diff = BS.diffForClient(st, onlyA);
  const upsertIds = diff.upserts.map((u) => u.id);
  assert.ok(upsertIds.includes(b.id));
  assert.ok(!upsertIds.includes(a.id), 'already-identical node is not re-sent');
});

test('tombstoneSubtree and isDescendantOf walk the tree', () => {
  const root = node({ id: BS.newId(), type: 'folder', title: 'F', url: null, mtime: 1000 });
  const child = node({ id: BS.newId(), parentId: root.id, mtime: 1000 });
  const grand = node({ id: BS.newId(), parentId: child.id, mtime: 1000 });
  const st = stateWith([root, child, grand]);

  assert.equal(BS.isDescendantOf(st, grand.id, root.id), true);
  assert.equal(BS.isDescendantOf(st, root.id, grand.id), false);
  const ids = BS.subtreeIds(st, root.id);
  assert.deepEqual(new Set(ids), new Set([root.id, child.id, grand.id]));

  BS.tombstoneSubtree(st, root.id, 5000, 'c1');
  for (const id of [root.id, child.id, grand.id]) {
    assert.equal(st.get(id).deleted, true, `${id} should be tombstoned`);
  }
});

test('posBetween gives a value strictly between neighbours and reindexes at the edges', () => {
  assert.ok(BS.posBetween(10, 20) > 10 && BS.posBetween(10, 20) < 20);
  assert.ok(BS.posBetween(null, 10) < 10);
  assert.ok(BS.posBetween(10, null) > 10);
  const tiny = BS.posBetween(1, 1 + 1e-9);
  assert.ok(tiny > 1 && tiny < 1 + 1e-9);

  // needsReindex takes the sibling records themselves, not a pair of positions.
  assert.equal(BS.needsReindex([{ pos: 1 }, { pos: 1 + 1e-9 }]), true, 'collapsed gap needs a reindex');
  assert.equal(BS.needsReindex([{ pos: 1 }, { pos: 2 }]), false);
  assert.equal(BS.needsReindex([]), false);
});

test('serializeState survives a JSON round-trip including tombstones', () => {
  const a = node({ id: BS.newId(), mtime: 1000 });
  const b = node({ id: BS.newId(), mtime: 1000, deleted: true });
  const st = stateWith([a, b]);
  const wire = JSON.parse(JSON.stringify(BS.serializeState(st)));
  const back = BS.deserializeState(wire);
  assert.equal(back.get(a.id).title, a.title);
  assert.equal(back.get(b.id).deleted, true);
  assert.ok(back.has('root:toolbar'), 'roots are re-seeded');
});

test('roots are stable ids and never travel as nodes', () => {
  const roots = BS.rootNodes();
  assert.equal(roots.length, 4);
  for (const r of roots) {
    assert.equal(r.kind, 'root');
    assert.equal(BS.isRootId(r.id), true);
    assert.equal(r.id, BS.rootSyncId(r.role));
  }
  assert.equal(BS.isRootId('deadbeef'), false);
});
