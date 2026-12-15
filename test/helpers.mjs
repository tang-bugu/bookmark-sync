/**
 * Shared harness for the merge-engine unit tests.
 *
 * merge-core.js is a classic script (no ESM) that publishes a single global `__BS`,
 * so we evaluate its exact bytes once in this context and re-export it. Loading it
 * through `vm.runInThisContext` is what the browser's importScripts does too.
 *
 * No dependencies, no filesystem writes, no network, no timers.
 */
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = path.join(here, '..', 'extension', 'src', 'shared', 'merge-core.js');

vm.runInThisContext(fs.readFileSync(SOURCE_PATH, 'utf8'));

/** The engine under test. */
export const BS = globalThis.__BS;

/** A fixed "now" so mtime arithmetic in the tests stays readable and deterministic. */
export const T0 = 1_700_000_000_000;

/** A bookmark record as a client would push it. */
export const bm = (id, parentId, title, url, mtime = T0, client = 'chrome-a', pos = 0) => ({
  id,
  kind: 'node',
  role: null,
  type: 'bookmark',
  parentId,
  title,
  url,
  pos,
  mtime,
  client,
  deleted: false
});

/** A folder record as a client would push it. */
export const folder = (id, parentId, title, mtime = T0, client = 'chrome-a', pos = 0) => ({
  id,
  kind: 'node',
  role: null,
  type: 'folder',
  parentId,
  title,
  url: null,
  pos,
  mtime,
  client,
  deleted: false
});

/** The same record flipped to a tombstone. */
export const gone = (node, mtime, client) => ({ ...node, deleted: true, mtime, client });

/** An authoritative bridge state containing nothing but the four logical roots. */
export const freshState = () => BS.deserializeState([]);

/** A client's local view (a Map of sync id -> record), as `diffForClient` expects it. */
export const localView = (records) => {
  const map = new Map();
  for (const r of records) map.set(r.id, { ...r });
  return map;
};

/** Ids of a record array, sorted, for order-insensitive comparison. */
export const ids = (records) => records.map((r) => r.id).sort();

/** A structural deep copy of a state Map, so a test can prove nothing was mutated. */
export const snapshot = (state) => new Map([...state].map(([id, node]) => [id, { ...node }]));

/**
 * Apply one client's push to the authoritative state, the way the bridge does.
 * Kept here so multi-client scenarios read like the protocol, not like Map plumbing.
 */
export const push = (state, records) => BS.mergeInto(state, records);

/** What the bridge would send this client after a push, given the client's own view. */
export const syncTo = (state, records) => {
  const diff = BS.diffForClient(state, localView(records));
  return { deletes: [...diff.deletes].sort(), upserts: diff.upserts.map((n) => n.id).sort() };
};
