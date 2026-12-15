/**
 * protocol.js — message type constants and small helpers shared by bridge and clients.
 * Classic script; defines global __BSP.
 */
(function (global) {
  'use strict';

  var PROTOCOL = 1;
  var DEFAULT_PORT = 8787;
  var DEFAULT_HOST = '127.0.0.1';

  var T = {
    // client -> bridge
    HELLO: 'hello',
    SNAPSHOT: 'snapshot',
    PUSH: 'push',
    PING: 'ping',
    // bridge -> client
    WELCOME: 'welcome',
    SYNC: 'sync',
    ACK: 'ack',
    PEERS: 'peers',
    REKEY: 'rekey',
    ERROR: 'error'
  };

  var ERR = {
    PROTOCOL: 'protocol',
    BAD_MESSAGE: 'bad_message',
    UNAUTHORIZED: 'unauthorized',
    INTERNAL: 'internal'
  };

  function makeHello(clientId, clientName, browser, version) {
    return {
      t: T.HELLO,
      clientId: clientId,
      clientName: clientName,
      browser: browser,
      version: version,
      protocol: PROTOCOL
    };
  }

  function makePush(ops, reqId) {
    var m = { t: T.PUSH, ops: ops };
    if (reqId) m.id = reqId;
    return m;
  }

  function makeSnapshot(nodes, baseRev, reqId) {
    var m = { t: T.SNAPSHOT, nodes: nodes, baseRev: baseRev || 0 };
    if (reqId) m.id = reqId;
    return m;
  }

  function makeSync(rev, upserts, deletes) {
    return { t: T.SYNC, rev: rev, upserts: upserts || [], deletes: deletes || [] };
  }

  function makeAck(id, rev) {
    return { t: T.ACK, id: id, rev: rev };
  }

  /**
   * Identity correction: `map` is {clientAssignedId: canonicalId}.
   *
   * Sent when the bridge recognises a record a client minted locally as the same bookmark
   * it already knows under a different id (see Store#mergeNodes). The client must re-key its
   * native-id mapping and apply this BEFORE the following `sync`, or it will create its own
   * duplicate copy of every bookmark on its first connection.
   */
  function makeRekey(map) {
    return { t: T.REKEY, map: map || {} };
  }

  function makeError(id, code, message) {
    var m = { t: T.ERROR, code: code, message: message || '' };
    if (id) m.id = id;
    return m;
  }

  function encode(msg) {
    return JSON.stringify(msg);
  }

  function decode(text) {
    if (typeof text !== 'string') return null;
    try {
      var m = JSON.parse(text);
      if (!m || typeof m !== 'object' || typeof m.t !== 'string') return null;
      return m;
    } catch (_) {
      return null;
    }
  }

  global.__BSP = {
    PROTOCOL: PROTOCOL,
    DEFAULT_PORT: DEFAULT_PORT,
    DEFAULT_HOST: DEFAULT_HOST,
    T: T,
    ERR: ERR,
    makeHello: makeHello,
    makePush: makePush,
    makeSnapshot: makeSnapshot,
    makeSync: makeSync,
    makeAck: makeAck,
    makeRekey: makeRekey,
    makeError: makeError,
    encode: encode,
    decode: decode
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
