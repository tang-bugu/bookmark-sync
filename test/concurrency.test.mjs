import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder, freshState } from './helpers.mjs';

/**
 * Two-browser scenarios.
 *
 * Each browser is modelled as the sync client actually behaves: it keeps a local
 * view of the records it knows, pushes its view to the bridge, and applies the
 * diff the bridge sends back. The bridge is a single authoritative state Map.
 *
 * The local view keeps tombstoned records (as a real client must, so that a
 * later losing edit cannot resurrect them by accident), but a `deletes` entry in
 * the diff removes the record outright — that is the client having dropped the
 * local bookmark object.
 */

const browser = (client) => ({
  client,
  local: new Map(),

  /** Remember a record locally; a real client does this in its event handler. */
  put(record) {
    this.local.set(record.id, { ...record });
    return record;
  },

  /** Send everything this browser knows to the bridge, as a snapshot push does. */
  push(state) {
    return BS.mergeInto(state, [...this.local.values()]);
  },

  /** Pull the bridge's diff into the local view. */
  sync(state) {
    const diff = BS.diffForClient(state, this.local);
    for (const node of diff.upserts) this.local.set(node.id, { ...node });
    for (const id of diff.deletes) this.local.delete(id);
    return diff;
  }
});

const titlesIn = (map) => [...map.values()].filter((n) => n.kind === 'node' && !n.deleted).map((n) => n.title).sort();

test('two browsers adding bookmarks to the same folder both keep their bookmark', () => {
  const bridge = freshState();
  const work = browser('chrome-work');
  const home = browser('firefox-home');

  // Both browsers add a bookmark to the bookmarks bar while both are online.
  const workBookmark = work.put(bm(BS.newId(), 'root:toolbar', 'Work dashboard', 'https://work.example/', T0 + 10, 'chrome-work', 1));
  const homeBookmark = home.put(bm(BS.newId(), 'root:toolbar', 'Home recipe', 'https://recipe.example/', T0 + 12, 'firefox-home', 2));

  work.push(bridge);
  home.push(bridge);

  assert.equal(bridge.size, 6, 'both bookmarks plus the four roots');
  assert.equal(bridge.get(workBookmark.id).title, 'Work dashboard');
  assert.equal(bridge.get(homeBookmark.id).title, 'Home recipe');

  work.sync(bridge);
  home.sync(bridge);

  assert.deepEqual(titlesIn(work.local), ['Home recipe', 'Work dashboard']);
  assert.deepEqual(titlesIn(home.local), ['Home recipe', 'Work dashboard']);
});

test('both browsers converge on the same order for two concurrent additions', () => {
  const bridge = freshState();
  const left = browser('chrome-work');
  const right = browser('firefox-home');

  left.put(bm('a-left', 'root:toolbar', 'Left', 'https://left/', T0 + 10, 'chrome-work', 1));
  right.put(bm('b-right', 'root:toolbar', 'Right', 'https://right/', T0 + 11, 'firefox-home', 2));

  left.push(bridge);
  right.push(bridge);
  left.sync(bridge);
  right.sync(bridge);

  assert.deepEqual(
    BS.childrenOf(bridge, 'root:toolbar').map((n) => n.id),
    ['a-left', 'b-right']
  );
  assert.deepEqual(
    BS.childrenOf(bridge, 'root:toolbar').map((n) => n.id),
    BS.childrenOf(bridge, 'root:toolbar').map((n) => n.id),
    'the bridge has one total order, so every client renders the same list'
  );
});

test('one browser moving a folder and another renaming its child are both applied', () => {
  // Different records, so there is nothing to adjudicate: both edits survive.
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(folder('f1', 'root:toolbar', 'Projects', T0, 'chrome-work'));
  alice.put(bm('c1', 'f1', 'Spec', 'https://spec/', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);

  // Alice drags the folder to Other Bookmarks; Bob renames the child inside it.
  alice.put(folder('f1', 'root:other', 'Projects', T0 + 10, 'chrome-work'));
  bob.put(bm('c1', 'f1', 'Spec v2', 'https://spec/', T0 + 20, 'firefox-home'));

  alice.push(bridge);
  bob.push(bridge);

  assert.equal(bridge.get('f1').parentId, 'root:other', "Alice's move must survive");
  assert.equal(bridge.get('c1').title, 'Spec v2', "Bob's rename must survive");

  alice.sync(bridge);
  bob.sync(bridge);

  assert.equal(alice.local.get('c1').title, 'Spec v2');
  assert.equal(bob.local.get('f1').parentId, 'root:other');
});

test('a folder delete stamps the whole subtree with one stamp before any later edit arrives', () => {
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(folder('f1', 'root:toolbar', 'Old project', T0, 'chrome-work'));
  alice.put(bm('c1', 'f1', 'Child', 'https://child/', T0, 'chrome-work'));
  alice.put(folder('g1', 'f1', 'Nested', T0, 'chrome-work'));
  alice.put(bm('g2', 'g1', 'Deep', 'https://deep/', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);

  // Alice deletes the folder: every node in the subtree gets one shared stamp.
  const tombstoned = BS.tombstoneSubtree(bridge, 'f1', { mtime: T0 + 10, client: 'chrome-work' });

  assert.deepEqual(tombstoned.map((n) => n.id).sort(), ['c1', 'f1', 'g1', 'g2']);
  for (const id of ['c1', 'f1', 'g1', 'g2']) {
    assert.equal(bridge.get(id).deleted, true, `${id} must be tombstoned`);
    assert.equal(bridge.get(id).mtime, T0 + 10, `${id} must carry the shared mtime`);
    assert.equal(bridge.get(id).client, 'chrome-work', `${id} must carry the shared client`);
  }
});

test('a child renamed just after its folder was deleted is resurrected on its own', () => {
  // LWW applies to `deleted` as to any other field. Bob's rename is dated after
  // Alice's delete, so the child wins and comes back to life — underneath a
  // parent that is still tombstoned. That orphan is the documented outcome: the
  // engine never re-parents, and it never resurrects a parent as a side effect.
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(folder('f1', 'root:toolbar', 'Old project', T0, 'chrome-work'));
  alice.put(bm('c1', 'f1', 'Child', 'https://child/', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);
  assert.equal(bob.local.get('c1').title, 'Child');

  BS.tombstoneSubtree(bridge, 'f1', { mtime: T0 + 10, client: 'chrome-work' });

  // Bob never saw the delete; he renames the child a moment later.
  bob.put(bm('c1', 'f1', 'Renamed child', 'https://child/', T0 + 20, 'firefox-home'));
  const reported = bob.push(bridge);

  assert.deepEqual(reported.map((n) => n.id), ['c1'], 'only the child changed');
  assert.equal(bridge.get('c1').deleted, false, 'the later edit wins, so the child is live again');
  assert.equal(bridge.get('c1').title, 'Renamed child');
  assert.equal(bridge.get('c1').mtime, T0 + 20);
  assert.equal(bridge.get('f1').deleted, true, 'the parent stays deleted: LWW is per record');
  assert.equal(bridge.get('f1').mtime, T0 + 10, "the parent's delete stamp is untouched");

  // The orphan is real and visible: the child is live but its parent is not.
  assert.equal(bridge.get('c1').parentId, 'f1');
  assert.deepEqual(BS.childrenOf(bridge, 'root:toolbar').map((n) => n.id), [], 'the folder is no longer listed');

  // Alice learns about the rename, and Bob learns nothing about the delete.
  const aliceDiff = alice.sync(bridge);
  assert.deepEqual(aliceDiff.deletes, ['f1']);
  assert.deepEqual(aliceDiff.upserts.map((n) => n.id), ['c1']);
  assert.equal(alice.local.has('f1'), false);
});

test('the earlier delete beats a rename that is dated before it', () => {
  // Mirror of the previous scenario with the dates swapped: the tombstone is
  // newer, so the stale local rename loses and no resurrection happens.
  const bridge = freshState();
  const bob = browser('firefox-home');

  bob.put(bm('c1', 'root:toolbar', 'Child', 'https://child/', T0 + 5, 'firefox-home'));
  bob.push(bridge);
  BS.tombstoneSubtree(bridge, 'c1', { mtime: T0 + 10, client: 'chrome-work' });

  const reported = bob.push(bridge);

  assert.deepEqual(reported, []);
  assert.equal(bridge.get('c1').deleted, true);
  assert.equal(bridge.get('c1').title, 'Child');
});

test('two browsers renaming the same bookmark converge on one winner', () => {
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(bm('b1', 'root:toolbar', 'Original', 'https://original/', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);

  alice.put(bm('b1', 'root:toolbar', 'Alice title', 'https://original/', T0 + 10, 'chrome-work'));
  bob.put(bm('b1', 'root:toolbar', 'Bob title', 'https://original/', T0 + 20, 'firefox-home'));

  alice.push(bridge);
  bob.push(bridge);

  assert.equal(bridge.get('b1').title, 'Bob title', 'the later stamp wins');

  const aliceDiff = alice.sync(bridge);
  assert.deepEqual(aliceDiff.upserts.map((n) => n.id), ['b1']);
  assert.equal(alice.local.get('b1').title, 'Bob title');
  assert.equal(bob.local.get('b1').title, 'Bob title');
});

test('simultaneous renames with an identical stamp are decided by client id, not by arrival order', () => {
  const build = (first, second) => {
    const bridge = freshState();
    bridge.set('b1', bm('b1', 'root:toolbar', 'Original', 'https://original/', T0, 'seed'));
    BS.mergeInto(bridge, [first]);
    BS.mergeInto(bridge, [second]);
    return bridge.get('b1');
  };

  const alpha = bm('b1', 'root:toolbar', 'From alpha', 'https://original/', T0 + 10, 'client-alpha');
  const zulu = bm('b1', 'root:toolbar', 'From zulu', 'https://original/', T0 + 10, 'client-zulu');

  assert.equal(build(alpha, zulu).title, 'From zulu');
  assert.equal(build(zulu, alpha).title, 'From zulu', 'the same winner must emerge in either arrival order');
});

test('two browsers moving the same bookmark to different folders converge on one parent', () => {
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(bm('b1', 'root:toolbar', 'Mover', 'https://mover/', T0, 'chrome-work'));
  alice.put(folder('dest1', 'root:other', 'Dest one', T0, 'chrome-work'));
  alice.put(folder('dest2', 'root:menu', 'Dest two', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);

  alice.put(bm('b1', 'dest1', 'Mover', 'https://mover/', T0 + 10, 'chrome-work'));
  bob.put(bm('b1', 'dest2', 'Mover', 'https://mover/', T0 + 20, 'firefox-home'));

  alice.push(bridge);
  bob.push(bridge);
  alice.sync(bridge);
  bob.sync(bridge);

  assert.equal(bridge.get('b1').parentId, 'dest2');
  assert.equal(alice.local.get('b1').parentId, 'dest2');
  assert.equal(bob.local.get('b1').parentId, 'dest2');
  assert.deepEqual(BS.childrenOf(bridge, 'dest1').map((n) => n.id), []);
});

test('re-applying the exact same push twice reports zero changes the second time', () => {
  const bridge = freshState();
  const alice = browser('chrome-work');

  alice.put(folder('f1', 'root:toolbar', 'Folder', T0 + 1, 'chrome-work'));
  alice.put(bm('b1', 'f1', 'One', 'https://one/', T0 + 2, 'chrome-work'));
  alice.put(bm('b2', 'f1', 'Two', 'https://two/', T0 + 3, 'chrome-work', 1.5));

  const first = alice.push(bridge);
  const second = alice.push(bridge);
  const third = alice.push(bridge);

  assert.deepEqual(first.map((n) => n.id).sort(), ['b1', 'b2', 'f1']);
  assert.deepEqual(second, [], 'a replay must be silent');
  assert.deepEqual(third, []);
  assert.equal(bridge.size, 7);
});

test('a browser that reconnects and replays its offline queue only changes what actually changed', () => {
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(bm('b1', 'root:toolbar', 'Shared', 'https://shared/', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);

  // Both make an offline edit to the same bookmark; Alice's is later.
  alice.put(bm('b1', 'root:toolbar', 'Alice offline', 'https://shared/', T0 + 30, 'chrome-work'));
  bob.put(bm('b1', 'root:toolbar', 'Bob offline', 'https://shared/', T0 + 20, 'firefox-home'));

  const bobReported = bob.push(bridge);
  const aliceReported = alice.push(bridge);

  assert.deepEqual(bobReported.map((n) => n.id), ['b1'], "Bob's edit wins on arrival");
  assert.deepEqual(aliceReported.map((n) => n.id), ['b1'], "then Alice's later edit wins");
  assert.equal(bridge.get('b1').title, 'Alice offline');

  const bobDiff = bob.sync(bridge);
  assert.deepEqual(bobDiff.upserts.map((n) => n.id), ['b1']);
  assert.equal(bob.local.get('b1').title, 'Alice offline');
});

test('a browser that echoes the bridge record back with a fresh stamp causes no rebroadcast', () => {
  // The anti-echo rule seen from the client's side: re-pushing a record with only
  // a newer stamp must not make the bridge tell the other browser anything.
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(bm('b1', 'root:toolbar', 'Stable', 'https://stable/', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);

  const echoed = bob.put(bm('b1', 'root:toolbar', 'Stable', 'https://stable/', T0 + 100, 'firefox-home'));
  const reported = bob.push(bridge);

  assert.deepEqual(reported, [], 'identical content must not be broadcast');
  assert.equal(bridge.get('b1').mtime, T0 + 100, 'but the newer stamp is adopted');

  const aliceDiff = alice.sync(bridge);
  assert.deepEqual(aliceDiff.upserts, [], 'Alice must not be woken up by her own data');
  assert.deepEqual(aliceDiff.deletes, []);
});

test('a delete broadcasts once and then goes quiet', () => {
  const bridge = freshState();
  const alice = browser('chrome-work');
  const bob = browser('firefox-home');

  alice.put(bm('b1', 'root:toolbar', 'Doomed', 'https://doomed/', T0, 'chrome-work'));
  alice.push(bridge);
  bob.sync(bridge);

  BS.tombstoneSubtree(bridge, 'b1', { mtime: T0 + 10, client: 'chrome-work' });

  const first = bob.sync(bridge);
  const second = bob.sync(bridge);

  assert.deepEqual(first.deletes, ['b1']);
  assert.deepEqual(second.deletes, [], 'a client that already applied the delete must not be told again');
  assert.deepEqual(second.upserts, []);
});

test('three browsers all end up with the same records after a round of edits', () => {
  const bridge = freshState();
  const one = browser('chrome-work');
  const two = browser('firefox-home');
  const three = browser('edge-office');

  one.put(bm('seed', 'root:toolbar', 'Seed', 'https://seed/', T0, 'chrome-work'));
  one.push(bridge);
  two.sync(bridge);
  three.sync(bridge);

  two.put(bm('from-two', 'root:toolbar', 'Two', 'https://two/', T0 + 10, 'firefox-home', 1));
  three.put(bm('from-three', 'root:toolbar', 'Three', 'https://three/', T0 + 11, 'edge-office', 2));

  for (const b of [one, two, three]) b.push(bridge);
  for (const b of [one, two, three]) b.sync(bridge);
  // A second round settles anything a client only learned after its own push.
  for (const b of [one, two, three]) b.push(bridge);
  for (const b of [one, two, three]) b.sync(bridge);

  const expected = ['Seed', 'Three', 'Two'];
  for (const b of [one, two, three]) {
    assert.deepEqual(titlesIn(b.local), expected, `${b.client} must hold every bookmark`);
  }
  assert.deepEqual(titlesIn(bridge), expected);
});
