/**
 * THE REGRESSION THIS FILE EXISTS FOR
 *
 * Every browser mints its own random sync id for each bookmark it finds, and no browser can
 * see the others. So on the first sync three browsers submit three *different* id sets for the
 * *same* physical bookmarks. Without identity resolution in the bridge, each client receives
 * back two "unknown" records per bookmark and creates two duplicates — the whole tree
 * triplicates on first contact.
 *
 * These tests drive the real Store + real protocol the daemon uses, with three simulated
 * clients that each write their own ids, and assert the tree ends up exactly the same size.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../bridge/store.js';

/** A tiny fake browser: native bookmarks in, sync ids minted locally, exactly like sync-client. */
class FakeClient {
  constructor(name, store) {
    this.name = name;
    this.store = store;
    this.idMap = new Map(); // syncId -> native
    this.native = new Map(); // native -> 'folder' | 'bookmark' record
    this.next = 1;
  }

  mint() {
    // Deterministic per-client ids, deliberately distinct across clients.
    return `${this.name}-${this.next++}`;
  }

  add(parentSyncId, title, url) {
    const nativeId = `n${this.name}${this.next}`;
    const syncId = this.mint();
    this.native.set(nativeId, {
      id: syncId,
      kind: 'node',
      type: url ? 'bookmark' : 'folder',
      parentId: parentSyncId,
      title,
      url: url || null,
      pos: 0,
      mtime: Date.now(),
      client: this.name,
      deleted: false
    });
    this.idMap.set(syncId, nativeId);
    return syncId;
  }

  nodes() {
    return [...this.native.values()].map((n) => ({ ...n, client: this.name }));
  }

  /** Send a snapshot, apply REKEY + SYNC, and create whatever the bridge asks for. */
  snapshot() {
    const before = this.nodes();
    const remap = this.store.resolveIdentities(before, this.name);
    const nodes = this.store.applyRemap(before, remap);
    const { changed } = this.store.mergeNodes(nodes, this.name);

    for (const [fromId, toId] of Object.entries(remap)) {
      const nativeId = this.idMap.get(fromId);
      if (!nativeId) continue;
      this.idMap.delete(fromId);
      this.idMap.set(toId, nativeId);
      const rec = this.native.get(nativeId);
      if (rec) rec.id = toId;
    }

    const localMap = new Map(nodes.map((n) => [n.id, n]));
    const diff = this.store.diffForClient(localMap);

    // Apply upserts the way sync-client.applyOne does: create only unknown ids.
    for (const up of diff.upserts) {
      if (up.kind !== 'node' || up.deleted) continue;
      if ([...this.idMap.keys()].includes(up.id)) continue;
      const nativeId = `n${this.name}x${this.next++}`;
      this.native.set(nativeId, { ...up, client: this.name });
      this.idMap.set(up.id, nativeId);
    }
    for (const delId of diff.deletes) {
      const nativeId = this.idMap.get(delId);
      if (!nativeId) continue;
      this.native.delete(nativeId);
      this.idMap.delete(delId);
    }
    return { changed, remap, diff };
  }

  live() {
    return [...this.native.values()].filter((n) => !n.deleted);
  }
}

function newStore() {
  return new Store({ persist: false });
}

test('three browsers with the same bookmarks do not duplicate on first sync', () => {
  const store = newStore();

  const seeds = [
    ['root:toolbar', 'Hacker News', 'https://news.ycombinator.com/'],
    ['root:toolbar', 'GitHub', 'https://github.com/'],
    ['root:other', 'Docs', null],
    ['root:other', 'node:fs', 'https://nodejs.org/api/fs.html']
  ];

  const clients = ['chrome', 'edge', 'firefox'].map((name) => new FakeClient(name, store));
  const built = clients.map((c) => {
    // Every browser has the same physical bookmarks, each with its own ids.
    const toolbarFolder = c.add('root:toolbar', 'Dev', null);
    const otherFolder = c.add('root:other', 'Docs', null);
    const ids = [];
    for (const [parent, title, url] of seeds) {
      const p = title === 'Docs' ? otherFolder : parent === 'root:toolbar' ? toolbarFolder : otherFolder;
      ids.push(c.add(p, title, url));
    }
    return { c, toolbarFolder, otherFolder, ids };
  });

  for (const { c } of built) c.snapshot();

  // Unique content per browser: 'Dev' folder, 'Docs' folder, and 4 bookmarks = 6 records.
  // Without identity resolution this would be 3 × 6 = 18.
  assert.equal(store.countLive(), 6, `store live=${store.countLive()}`);

  // Second round: everyone re-snapshots with the canonical ids; still no growth.
  for (const { c } of built) c.snapshot();
  assert.equal(store.countLive(), 6, 'second sync must be a no-op');

  // And each client's own tree must not have gained copies either.
  for (const { c } of built) {
    assert.equal(c.live().length, 6, `${c.name} live=${c.live().length}`);
  }
});

test('identical title+url under the same folder collapses, a different url does not', () => {
  const store = newStore();
  const a = new FakeClient('chrome', store);
  a.add('root:toolbar', 'A', null);
  a.snapshot();

  const b = new FakeClient('firefox', store);
  b.add('root:toolbar', 'A', null);
  b.snapshot();
  assert.equal(store.countLive(), 1, 'the two "A" folders are one folder');

  // Both browsers hold the same bookmark inside that now-canonical folder.
  const canonFolder = [...store.nodes.values()].find((n) => n.title === 'A' && n.kind === 'node').id;
  a.add(canonFolder, 'same', 'https://x.test/');
  b.add(canonFolder, 'same', 'https://x.test/');
  a.snapshot();
  b.snapshot();
  assert.equal(store.countLive(), 2, 'one folder + one bookmark, not two bookmarks');

  // A genuinely different url must NOT collapse.
  const c1 = new FakeClient('edge', store);
  c1.add(canonFolder, 'same', 'https://y.test/');
  c1.snapshot();
  assert.equal(store.countLive(), 3);
});

test('a second batch from the same client does not re-adopt its own records', () => {
  const store = newStore();
  const a = new FakeClient('chrome', store);
  a.add('root:toolbar', 'Solo', 'https://solo.test/');
  a.snapshot();
  assert.equal(store.countLive(), 1);

  // Client loses its mapping and re-uploads the same content under a fresh id.
  a.idMap.clear();
  a.native.clear();
  a.add('root:toolbar', 'Solo', 'https://solo.test/');
  const second = a.snapshot();
  // Same client id => not treated as a different browser => a new record is legitimate.
  assert.equal(second.remap ? Object.keys(second.remap).length : 0, 0);
});

test('rekey chains reparent children onto canonical ids', () => {
  const store = newStore();
  const a = new FakeClient('chrome', store);
  const folder = a.add('root:toolbar', 'Shared', null);
  a.add(folder, 'Child', 'https://child.test/');
  a.snapshot();

  const b = new FakeClient('firefox', store);
  const folderB = b.add('root:toolbar', 'Shared', null);
  b.add(folderB, 'Child', 'https://child.test/');
  const res = b.snapshot();

  assert.equal(store.countLive(), 2, 'folder + child, not four records');
  // The child was remapped onto the canonical child, whose parent is the canonical folder.
  const remapped = Object.keys(res.remap || {});
  assert.ok(remapped.length >= 1, 'at least the folder id was remapped');
  const child = [...store.nodes.values()].find((n) => n.title === 'Child');
  assert.ok(child, 'child exists in store');
  assert.equal(child.parentId, [...store.nodes.values()].find((n) => n.title === 'Shared').id);
});
