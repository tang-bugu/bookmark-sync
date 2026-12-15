/**
 * background.js (Chromium MV3) — loads the shared engine into the service worker.
 *
 * Order matters: merge-core defines __BS, protocol defines __BSP, sync-client uses both,
 * the platform adapter uses __BS, and boot.js wires everything together.
 */
importScripts(
  'shared/merge-core.js',
  'shared/protocol.js',
  'shared/sync-client.js',
  'platform.js',
  'shared/boot.js'
);
