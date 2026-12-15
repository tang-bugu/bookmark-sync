/**
 * build.js — assembles the three store-ready extension folders in dist/.
 *
 *   dist/chrome/    MV3  (also used for Edge)
 *   dist/edge/      MV3  copy of chrome with the Edge-specific name
 *   dist/firefox/   MV2
 *
 * No bundler, no dependencies: the shared sources are plain classic scripts that
 * are copied verbatim alongside the per-browser manifest, adapter and entry point.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { writeIcons } = require('./icons');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'extension', 'src');
const SHARED = path.join(SRC, 'shared');
const UI = path.join(SHARED, 'ui');
const DIST = path.join(ROOT, 'dist');

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function require_(p) {
  if (!fs.existsSync(p)) throw new Error('missing required source: ' + p);
  return p;
}

/** Copy the files every build needs, laid out the way the manifests reference them. */
function copyShared(dest) {
  copyFile(require_(path.join(SHARED, 'merge-core.js')), path.join(dest, 'shared', 'merge-core.js'));
  copyFile(require_(path.join(SHARED, 'protocol.js')), path.join(dest, 'shared', 'protocol.js'));
  copyFile(require_(path.join(SHARED, 'sync-client.js')), path.join(dest, 'shared', 'sync-client.js'));
  copyFile(require_(path.join(SHARED, 'boot.js')), path.join(dest, 'shared', 'boot.js'));

  // The manifest points at popup/ and options/; the sources live in shared/ui/.
  for (const f of ['popup.html', 'popup.css', 'popup.js']) {
    copyFile(require_(path.join(UI, f)), path.join(dest, 'popup', f));
  }
  for (const f of ['options.html', 'options.css', 'options.js']) {
    copyFile(require_(path.join(UI, f)), path.join(dest, 'options', f));
  }
}

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(require_(path.join(dir, 'manifest.json')), 'utf8'));
}

function writeManifest(dest, manifest) {
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

/** Sanity-check that every path the manifest mentions actually exists in the build. */
function verify(dest, manifest) {
  const referenced = new Set();
  const bg = manifest.background || {};
  if (typeof bg.service_worker === 'string') referenced.add(bg.service_worker);
  if (Array.isArray(bg.scripts)) bg.scripts.forEach((s) => referenced.add(s));
  const action = manifest.action || manifest.browser_action || {};
  if (action.default_popup) referenced.add(action.default_popup);
  if (manifest.options_ui && manifest.options_ui.page) referenced.add(manifest.options_ui.page);
  for (const group of [manifest.icons, action.default_icon]) {
    if (group) Object.values(group).forEach((p) => referenced.add(p));
  }

  const missing = [];
  for (const rel of referenced) {
    if (!fs.existsSync(path.join(dest, rel))) missing.push(rel);
  }
  if (missing.length) throw new Error('build is missing manifest targets in ' + dest + ': ' + missing.join(', '));

  // Every shipped script must at least PARSE. A stray missing bracket in boot.js once shipped
  // clean through this very check and left all three extensions unable to load: nothing else
  // in the toolchain ever feeds these files to a JavaScript parser.
  const bad = [];
  for (const file of walkJs(dest)) {
    try {
      new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file });
    } catch (err) {
      bad.push(path.relative(dest, file) + ': ' + err.message);
    }
  }
  if (bad.length) throw new Error('build produced scripts that do not parse in ' + dest + ':\n  ' + bad.join('\n  '));

  return referenced.size;
}

/** Every .js file under `dir`, recursively. */
function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function buildChromium(kind) {
  const dest = path.join(DIST, kind);
  rmrf(dest);

  const srcDir = path.join(SRC, 'chromium');
  copyShared(dest);
  copyFile(require_(path.join(srcDir, 'platform.js')), path.join(dest, 'platform.js'));
  copyFile(require_(path.join(srcDir, 'background.js')), path.join(dest, 'background.js'));

  const manifest = readManifest(srcDir);
  if (kind === 'edge') {
    manifest.name = 'Bookmark Sync (Local) for Edge';
  }
  writeManifest(dest, manifest);
  writeIcons(path.join(dest, 'icons'));

  const count = verify(dest, manifest);
  return { kind, dest, manifestVersion: manifest.manifest_version, referenced: count };
}

function buildFirefox() {
  const dest = path.join(DIST, 'firefox');
  rmrf(dest);

  const srcDir = path.join(SRC, 'firefox');
  copyShared(dest);
  copyFile(require_(path.join(srcDir, 'platform.js')), path.join(dest, 'platform.js'));

  const manifest = readManifest(srcDir);
  writeManifest(dest, manifest);
  writeIcons(path.join(dest, 'icons'));

  const count = verify(dest, manifest);
  return { kind: 'firefox', dest, manifestVersion: manifest.manifest_version, referenced: count };
}

function main() {
  rmrf(DIST);
  fs.mkdirSync(DIST, { recursive: true });

  const results = [buildChromium('chrome'), buildChromium('edge'), buildFirefox()];

  for (const r of results) {
    console.log(
      '  ' + r.kind.padEnd(8) + ' MV' + r.manifestVersion +
      '  -> ' + path.relative(ROOT, r.dest) +
      '  (' + r.referenced + ' manifest targets verified)'
    );
  }
  console.log('\nBuild complete. Load dist/chrome or dist/firefox via "Load unpacked".');
}

main();
