import test from 'node:test';
import assert from 'node:assert/strict';

import { BS, T0, bm, folder } from './helpers.mjs';

/**
 * Last-writer-wins adjudication (PROTOCOL.md §5.1) and the anti-echo content
 * comparison (§5.2 rule 3). `wins` must be a strict order: total, antisymmetric
 * and order-independent, otherwise two browsers could disagree about which of
 * two edits is authoritative.
 */

const a = bm('n1', 'root:toolbar', 'alpha', 'https://alpha/', T0, 'chrome-a');
const b = bm('n1', 'root:toolbar', 'beta', 'https://beta/', T0, 'chrome-b');

test('a later mtime wins', () => {
  assert.equal(BS.wins({ ...a, mtime: T0 + 1 }, a), true);
});

test('an earlier mtime loses', () => {
  assert.equal(BS.wins({ ...a, mtime: T0 - 1 }, a), false);
});

test('a wildly later mtime in either direction is decided by mtime, not client name', () => {
  const newerLowClient = { ...a, mtime: T0 + 1000, client: 'zzz' };
  const olderHighClient = { ...a, mtime: T0, client: 'aaa' };
  assert.equal(BS.wins(newerLowClient, olderHighClient), true);
  assert.equal(BS.wins(olderHighClient, newerLowClient), false);
});

test('an absent current record always loses', () => {
  assert.equal(BS.wins(a, undefined), true);
  assert.equal(BS.wins(a, null), true);
});

test('equal mtime is broken by the lexicographically higher client id', () => {
  assert.equal(BS.wins(b, a), true, 'chrome-b must beat chrome-a');
  assert.equal(BS.wins(a, b), false, 'chrome-a must lose to chrome-b');
});

test('the tie-break does not depend on which record arrives first', () => {
  // Same pair, both orderings, must name the same winner.
  const firstToArrive = { ...a };
  const secondToArrive = { ...b };
  const winnerForward = BS.wins(secondToArrive, firstToArrive) ? secondToArrive : firstToArrive;
  const winnerBackward = BS.wins(firstToArrive, secondToArrive) ? firstToArrive : secondToArrive;

  assert.equal(winnerForward.client, 'chrome-b');
  assert.equal(winnerBackward.client, 'chrome-b');
});

test('the tie-break is antisymmetric: exactly one of two equal-stamped records wins', () => {
  const clients = ['a', 'b', 'z', 'firefox-home', 'chrome-work', 'edge-office'];
  for (const left of clients) {
    for (const right of clients) {
      if (left === right) continue;
      const l = { ...a, client: left };
      const r = { ...a, client: right };
      assert.notEqual(BS.wins(l, r), BS.wins(r, l), `${left} vs ${right} must not be mutual`);
    }
  }
});

test('identical mtime and client is not a win for either side', () => {
  // A record cannot beat itself: this is what makes a repeated push a no-op.
  assert.equal(BS.wins(a, { ...a }), false);
});

test('client comparison is a plain string comparison, so "chrome-9" beats "chrome-10"', () => {
  // The tie-break is deterministic, not "natural": '9' > '1' as characters. That
  // is deliberate — any total, order-independent rule converges, and reading it as
  // a number would make the winner depend on how a client names itself.
  const nine = { ...a, client: 'chrome-9' };
  const ten = { ...a, client: 'chrome-10' };
  assert.equal(BS.wins(nine, ten), true);
  assert.equal(BS.wins(ten, nine), false);
});

test('wins ignores content entirely, comparing only the stamp', () => {
  const renamed = { ...a, title: 'completely different', parentId: 'root:other', url: 'https://x/' };
  assert.equal(BS.wins(renamed, a), false, 'same stamp, no client tie-break applies');
  assert.equal(BS.wins({ ...renamed, mtime: T0 + 1 }, a), true);
});

test('a tombstone competes in the same way as a live record', () => {
  const live = a;
  const deadLater = { ...a, deleted: true, mtime: T0 + 1 };
  const deadEarlier = { ...a, deleted: true, mtime: T0 - 1 };

  assert.equal(BS.wins(deadLater, live), true, 'a later delete beats an earlier live record');
  assert.equal(BS.wins(deadEarlier, live), false, 'an earlier delete loses to a later live record');
  assert.equal(BS.wins(deadLater, { ...deadLater, mtime: T0 + 2 }), false);
});

test('tombstone ties are broken by client just like live records', () => {
  const deadA = { ...a, deleted: true, mtime: T0, client: 'chrome-a' };
  const deadB = { ...a, deleted: true, mtime: T0, client: 'chrome-b' };
  assert.equal(BS.wins(deadB, deadA), true);
  assert.equal(BS.wins(deadA, deadB), false);
});

test('a negative mtime still orders correctly', () => {
  assert.equal(BS.wins({ ...a, mtime: -1 }, { ...a, mtime: -2 }), true);
  assert.equal(BS.wins({ ...a, mtime: -2 }, { ...a, mtime: -1 }), false);
});

test('wins is transitive across a chain of records', () => {
  const r1 = { ...a, mtime: 1, client: 'a' };
  const r2 = { ...a, mtime: 1, client: 'b' };
  const r3 = { ...a, mtime: 2, client: 'a' };

  assert.equal(BS.wins(r2, r1), true);
  assert.equal(BS.wins(r3, r2), true);
  assert.equal(BS.wins(r3, r1), true, 'transitivity must hold so merges converge');
});

/**
 * sameContent — "did anything but the stamp change?"
 */

test('sameContent ignores mtime and client but catches every content field', async (t) => {
  const base = bm('n1', 'root:toolbar', 'Title', 'https://a/', T0, 'chrome-a');
  const sameContentCases = {
    'a newer mtime alone': { ...base, mtime: T0 + 500 },
    'a different client alone': { ...base, client: 'firefox-home' },
    'both a newer stamp and a different client': { ...base, mtime: T0 + 500, client: 'firefox-home' }
  };
  for (const [label, other] of Object.entries(sameContentCases)) {
    await t.test(`treats ${label} as identical content`, () => {
      assert.equal(BS.sameContent(base, other), true);
    });
  }

  const differingCases = {
    kind: { ...base, kind: 'root' },
    type: { ...base, type: 'folder', url: null },
    role: { ...base, role: 'toolbar' },
    parentId: { ...base, parentId: 'root:other' },
    title: { ...base, title: 'Other' },
    url: { ...base, url: 'https://b/' },
    deleted: { ...base, deleted: true }
  };
  for (const [field, other] of Object.entries(differingCases)) {
    await t.test(`detects a change in ${field}`, () => {
      assert.equal(BS.sameContent(base, other), false);
    });
  }

  // `pos` is deliberately NOT content. Sort order is a local presentation detail: one browser
  // inserting a sibling shifts every following index, so treating pos as content would make
  // each browser broadcast the whole sibling run, whose re-application shifts indices again —
  // an endless echo loop. Order travels once on creation; each browser sorts locally after.
  await t.test('ignores a changed pos, so reordering cannot echo between browsers', () => {
    assert.equal(BS.sameContent(base, { ...base, pos: base.pos + 1 }), true);
    assert.equal(BS.sameContent(base, { ...base, pos: base.pos + 999 }), true);
  });
});

test('sameContent is symmetric', () => {
  const left = bm('n1', 'root:toolbar', 'A', 'https://a/', T0, 'chrome-a');
  const right = bm('n1', 'root:toolbar', 'A', 'https://a/', T0 + 9, 'chrome-b');
  assert.equal(BS.sameContent(left, right), BS.sameContent(right, left));
  assert.equal(BS.sameContent(left, right), true);
});

test('sameContent rejects missing operands', () => {
  assert.equal(BS.sameContent(null, bm('n1', 'root:toolbar', 'A', 'https://a/')), false);
  assert.equal(BS.sameContent(bm('n1', 'root:toolbar', 'A', 'https://a/'), null), false);
});

test('sameContent ignores pos entirely, so a reorder is never content', () => {
  // See the pos subtest above: treating pos as content is what makes sibling inserts echo
  // between browsers forever. Both 1.0 and 1.5 must compare equal to 1.
  const n = folder('f1', 'root:toolbar', 'F', T0, 'chrome-a', 1);
  assert.equal(BS.sameContent(n, { ...n, pos: 1.0 }), true);
  assert.equal(BS.sameContent(n, { ...n, pos: 1.5 }), true);
});

test('sameContent tolerates sub-nanometric float drift in pos', () => {
  // Positions are float-interpolated midpoints, so exact equality is not reliable.
  const n = folder('f1', 'root:toolbar', 'F', T0, 'chrome-a', 1);
  assert.equal(BS.sameContent(n, { ...n, pos: 1 + 1e-12 }), true);
});

test('sameContent of a root against a node with the same fields still differs by kind', () => {
  const root = BS.rootNodes()[0];
  assert.equal(BS.sameContent(root, { ...root, kind: 'node' }), false);
});
