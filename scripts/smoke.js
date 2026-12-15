// smoke.js — quick sanity check that merge-core.js loads as a classic script in Node.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'src', 'shared', 'merge-core.js'), 'utf8');
const ctx = { console, crypto: require('crypto').webcrypto, Set, Map, Uint8Array, Math, Object, Array };
vm.createContext(ctx);
vm.runInContext(src, ctx, { filename: 'merge-core.js' });

const BS = ctx.__BS;
if (!BS) throw new Error('__BS not defined');

const a = BS.normalizeNode({ id: 'a', type: 'bookmark', parentId: 'root:toolbar', title: 'A', url: 'https://a/', pos: 1, mtime: 10, client: 'c1' });
if (!a) throw new Error('normalizeNode rejected a valid record');
if (BS.normalizeNode({ id: 'b', type: 'bookmark', parentId: 'root:toolbar', url: '' }) !== null) {
  throw new Error('normalizeNode accepted a bookmark without url');
}

const state = BS.deserializeState([]);
const changed = BS.mergeInto(state, [a]);
if (changed.length !== 1) throw new Error('merge did not accept the node');

const again = BS.mergeInto(state, [Object.assign({}, a, { mtime: 5 })]);
if (again.length !== 0) throw new Error('stale write was accepted');

const dup = BS.mergeInto(state, [Object.assign({}, a)]);
if (dup.length !== 0) throw new Error('identical write produced a broadcast');

console.log('smoke ok: __BS exports ' + Object.keys(BS).length + ' members');
