/**
 * load-core.js — loads the shared "classic script" modules into this Node process.
 *
 * `extension/src/shared/merge-core.js` and `extension/src/shared/protocol.js` are deliberately
 * NOT ES modules: the exact same bytes run inside a Chrome/Edge MV3 service worker
 * (importScripts) and a Firefox MV2 background page (background.scripts). They publish
 * `globalThis.__BS` / `globalThis.__BSP`.
 *
 * Instead of duplicating the merge logic (which would let the bridge and the browsers drift
 * apart), we evaluate those files here with `vm.runInThisContext`. That keeps their globals on
 * *this* process's globalThis — exactly the view a browser background page has — so the bridge
 * and the extensions run literally the same merge code.
 *
 * Loading is idempotent; call `getShared()` from anywhere.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path of `extension/src/shared/`, resolved from this file (works on any CWD). */
export const SHARED_DIR = path.resolve(HERE, '..', 'extension', 'src', 'shared');
export const MERGE_CORE_PATH = path.join(SHARED_DIR, 'merge-core.js');
export const PROTOCOL_PATH = path.join(SHARED_DIR, 'protocol.js');

/** @type {{BS: object, BSP: object, MERGE_CORE_PATH: string, PROTOCOL_PATH: string} | null} */
let cache = null;

function evalClassicScript(file) {
  const source = fs.readFileSync(file, 'utf8');
  // runInThisContext (not runInNewContext) is the point: the script writes its global onto
  // this process's globalThis, so every module in the bridge sees the same instance.
  vm.runInThisContext(source, { filename: file, displayErrors: true });
}

/**
 * Evaluate merge-core.js + protocol.js (once) and return the two globals.
 * @returns {{BS: any, BSP: any, MERGE_CORE_PATH: string, PROTOCOL_PATH: string}}
 */
export function getShared() {
  if (cache) return cache;

  if (!globalThis.__BS) evalClassicScript(MERGE_CORE_PATH);
  if (!globalThis.__BSP) evalClassicScript(PROTOCOL_PATH);

  if (!globalThis.__BS || typeof globalThis.__BS.mergeInto !== 'function') {
    throw new Error(
      `merge-core.js did not define globalThis.__BS (looked at ${MERGE_CORE_PATH})`
    );
  }
  if (!globalThis.__BSP || !globalThis.__BSP.T) {
    throw new Error(
      `protocol.js did not define globalThis.__BSP (looked at ${PROTOCOL_PATH})`
    );
  }

  cache = {
    BS: globalThis.__BS,
    BSP: globalThis.__BSP,
    MERGE_CORE_PATH,
    PROTOCOL_PATH
  };
  return cache;
}

/** Convenience: just the merge engine. */
export function getMergeCore() {
  return getShared().BS;
}

/** Convenience: just the protocol constants/helpers. */
export function getProtocol() {
  return getShared().BSP;
}
