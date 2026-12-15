#!/usr/bin/env node
/**
 * cli.js — command line entry point for the bookmark-sync bridge daemon.
 *
 *   bookmark-sync start  [--port 8787] [--state <path>] [--detach]
 *   bookmark-sync status [--state <path>]
 *   bookmark-sync export <file> [--state <path>]
 *   bookmark-sync import <file> [--state <path>]
 *   bookmark-sync reset  [--yes] [--state <path>]
 *
 * `status`, `export` and `import` work directly against the state file and do NOT need a
 * running daemon. `start` runs in the foreground unless `--detach` is given.
 *
 * All of this is Node builtins only.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startBridge, defaultStatePath } from './bridge.js';
import { Store } from './store.js';
import { getProtocol } from './load-core.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(HERE, 'cli.js');

const USAGE = `bookmark-sync — local-only cross-browser bookmark sync bridge

USAGE
  bookmark-sync <command> [options]

COMMANDS
  start                Run the bridge daemon in the foreground.
  status               Show rev, node counts and the last save time.
  export <file>        Dump the current state JSON to <file>.
  import <file>        Merge a previously exported file into the state.
  reset [--yes]        Delete the state file (requires --yes).

OPTIONS
  --port <n>           Port to listen on (default 8787, loopback only).
  --state <path>       State file path (default ${defaultStatePath()}).
  --detach             Detach 'start' into the background and return immediately.
  --yes                Confirm a destructive command (reset).
  --help, -h           Show this help.

EXAMPLES
  bookmark-sync start
  bookmark-sync start --port 8788 --detach
  bookmark-sync status
  bookmark-sync export ./bookmarks-export.json
  bookmark-sync import ./bookmarks-export.json
  bookmark-sync reset --yes

The bridge only ever listens on 127.0.0.1 — it is never reachable from the network.
`;

const LOOPBACK = '127.0.0.1';

// ── helpers ────────────────────────────────────────────────────────────────

function ts() {
  return new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
}

/** Compact, greppable log lines: `[12:04:31.887] message`. */
function log(msg) {
  process.stdout.write(`[${ts()}] ${msg}\n`);
}

function die(msg, code = 1) {
  process.stderr.write(`error: ${msg}\n`);
  process.exit(code);
}

function readStateFile(statePath) {
  let raw;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, data: null };
    throw err;
  }
  try {
    return { exists: true, data: JSON.parse(raw) };
  } catch (err) {
    return { exists: true, data: null, corrupt: err.message };
  }
}

function describeState(statePath) {
  const { exists, data, corrupt } = readStateFile(statePath);
  if (!exists) {
    return { exists: false, rev: 0, live: 0, tombstones: 0, total: 0, savedAt: null, corrupt: null };
  }
  if (!data) {
    return { exists: true, rev: 0, live: 0, tombstones: 0, total: 0, savedAt: null, corrupt: corrupt || 'unreadable' };
  }
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  let live = 0;
  let tombstones = 0;
  for (const n of nodes) {
    if (!n || n.kind === 'root') continue;
    if (n.deleted) tombstones += 1;
    else live += 1;
  }
  return {
    exists: true,
    rev: Number.isFinite(data.rev) ? data.rev : 0,
    live,
    tombstones,
    total: nodes.length,
    savedAt: typeof data.savedAt === 'string' ? data.savedAt : null,
    corrupt: null
  };
}

// ── commands ───────────────────────────────────────────────────────────────

async function cmdStart(opts) {
  const port = opts.port;
  const statePath = opts.state;

  if (opts.detach) {
    // Re-exec this very CLI without --detach, fully detached from this terminal.
    const child = spawn(process.execPath, [CLI_PATH, 'start', '--port', String(port), '--state', statePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    log(`bridge detached (pid ${child.pid}) — ws://${LOOPBACK}:${port}`);
    log(`state: ${statePath}`);
    return;
  }

  const BSP = getProtocol();

  let handle;
  try {
    handle = await startBridge({ port, host: LOOPBACK, statePath, log });
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      die(`port ${port} is already in use — is another bridge running? (try --port <other>)`);
    }
    if (err && err.code === 'EACCES') {
      die(`permission denied binding port ${port}`);
    }
    die(`failed to start: ${err && err.message ? err.message : err}`);
    return;
  }

  const st = handle.stats();
  const line = (s) => `  ${s}`;
  process.stdout.write(
    [
      '',
      '  ┌──────────────────────────────────────────────────────────────┐',
      '  │  bookmark-sync bridge                                        │',
      '  └──────────────────────────────────────────────────────────────┘',
      line(`listening   ws://${LOOPBACK}:${port}`),
      line(`subprotocol bookmark-sync.v1   (protocol ${BSP.PROTOCOL})`),
      line(`state file  ${statePath}`),
      line(`revision    ${st.rev}`),
      line(`nodes       ${st.liveNodes} live, ${st.tombstones} tombstone(s)`),
      '',
      line('Waiting for browser extensions. Ctrl+C to stop.'),
      ''
    ].join('\n')
  );

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received — saving state and shutting down`);
    try {
      await handle.close();
      log('state saved; goodbye');
    } catch (err) {
      process.stderr.write(`error while shutting down: ${err && err.message}\n`);
      process.exitCode = 1;
    }
    process.exit();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // SIGHUP is what a closing console sends on POSIX.
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
  // SIGBREAK is the Windows equivalent of Ctrl+Break; handling it keeps Ctrl+Break from
  // skipping the final save on the platform most users of this tool are on.
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));

  // Keep the process alive on the server handle alone; the timers inside are unref'd.
  await new Promise(() => {});
}

function cmdStatus(opts) {
  const info = describeState(opts.state);
  const port = opts.port;

  process.stdout.write(
    [
      `state file   ${opts.state}`,
      `exists       ${info.exists ? 'yes' : 'no (daemon has never saved)'}`,
      info.corrupt ? `corrupt      ${info.corrupt}` : null,
      `revision     ${info.rev}`,
      `nodes        ${info.live} live, ${info.tombstones} tombstone(s), ${info.total} records total`,
      `last saved   ${info.savedAt || 'never'}`,
      `ws url       ws://${LOOPBACK}:${port}`
    ]
      .filter((l) => l !== null)
      .join('\n') + '\n'
  );
}

function cmdExport(opts, target) {
  if (!target) die('export requires a destination file: bookmark-sync export <file>');
  const store = new Store({ statePath: opts.state, log, persist: false });
  store.load();
  const out = {
    version: 1,
    rev: store.rev,
    savedAt: new Date().toISOString(),
    nodes: store.snapshot()
  };
  const abs = path.resolve(target);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(out, null, 2), 'utf8');
  log(`exported rev ${store.rev} (${out.nodes.length} records) → ${abs}`);
}

function cmdImport(opts, source) {
  if (!source) die('import requires a source file: bookmark-sync import <file>');

  const abs = path.resolve(source);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') die(`no such file: ${abs}`);
    die(`could not read ${abs}: ${err.message}`);
    return;
  }

  const incoming = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.nodes) ? parsed.nodes : null;
  if (!incoming) die(`${abs} does not look like an export (expected a "nodes" array)`);

  const store = new Store({ statePath: opts.state, log });
  store.load();
  const before = store.rev;
  const { changed } = store.mergeNodes(incoming, 'cli-import');
  if (changed.length > 0) store.save();

  log(
    `imported ${incoming.length} record(s) from ${abs}: ` +
      `${changed.length} changed, rev ${before} → ${store.rev}`
  );
}

function cmdReset(opts) {
  if (!opts.yes) {
    process.stderr.write(
      `about to delete ${opts.state}\n` +
        `this discards ALL synced bookmarks and tombstones.\n` +
        `re-run with --yes to confirm:  bookmark-sync reset --yes\n`
    );
    process.exit(1);
  }

  const abs = path.resolve(opts.state);
  let removed = false;
  try {
    fs.unlinkSync(abs);
    removed = true;
  } catch (err) {
    if (err.code !== 'ENOENT') die(`could not delete ${abs}: ${err.message}`);
  }
  // Clean up a leftover temp file from an interrupted save, if any.
  try {
    fs.unlinkSync(`${abs}.tmp`);
  } catch {
    /* nothing to clean */
  }

  log(removed ? `deleted ${abs}` : `nothing to delete (${abs} did not exist)`);
}

// ── argument parsing ───────────────────────────────────────────────────────

function parseCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      port: { type: 'string' },
      state: { type: 'string' },
      detach: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });

  const port = values.port === undefined ? 8787 : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    die(`--port must be an integer between 1 and 65535 (got ${JSON.stringify(values.port)})`);
  }

  return {
    command: positionals[0] || null,
    args: positionals.slice(1),
    opts: {
      port,
      state: values.state ? path.resolve(values.state) : defaultStatePath(),
      detach: values.detach === true,
      yes: values.yes === true,
      help: values.help === true
    }
  };
}

async function main() {
  let parsed;
  try {
    parsed = parseCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n\n`);
    process.stdout.write(USAGE);
    process.exit(2);
  }

  const { command, args, opts } = parsed;

  if (opts.help || command === 'help' || command === null) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  switch (command) {
    case 'start':
      await cmdStart(opts);
      return;
    case 'status':
      cmdStatus(opts);
      return;
    case 'export':
      cmdExport(opts, args[0]);
      return;
    case 'import':
      cmdImport(opts, args[0]);
      return;
    case 'reset':
      cmdReset(opts);
      return;
    default:
      process.stderr.write(`error: unknown command "${command}"\n\n`);
      process.stdout.write(USAGE);
      process.exit(2);
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
