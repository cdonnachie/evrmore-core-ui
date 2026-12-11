'use strict';
// Dashboard for an Evrmore Core node. Serves the page in public/ and a small JSON API. The
// browser never talks to the node: only the calls below are made, none of which can spend,
// sign or move anything. The few that change something (settings, and the wallet's new
// address, encryption, unlock and words) take requests from the app's own page alone.
//
// Evrmore Core descends from a Bitcoin Core around 0.16, so several fields a modern node
// reports are missing here: connections_in/out, peer connection_type and peer network all
// arrived later. They are derived from getpeerinfo instead of shown as blanks.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns').promises;
const geo = require('./geo');

const PORT = Number(process.env.PORT || 3000);
const RPC_URL = `http://${process.env.RPC_HOST || '127.0.0.1'}:${process.env.RPC_PORT || 18819}/`;
const RPC_USER = process.env.RPC_USER || '';
const RPC_PASS = process.env.RPC_PASS || '';
const RPC_AUTH = 'Basic ' + Buffer.from(`${RPC_USER}:${RPC_PASS}`).toString('base64');

// Shown on the Connect tab, including the RPC credentials: an EvrLight seller configured by
// hand needs them, and Umbrel's own Bitcoin app shows them for the same reason. Two things
// this depends on, both worth knowing. The app's "Require Umbrel login" setting is what keeps
// a browser on the home network out, so leaving it on matters. And other containers on the
// Umbrel's Docker network reach this server directly, without that proxy, so any app
// installed on the same device can read them here.
const CONNECT = {
  p2pPort: Number(process.env.P2P_PORT || 18820),
  rpcHost: process.env.RPC_HOST || '127.0.0.1',
  rpcPort: Number(process.env.RPC_PORT || 18819),
  rpcUser: RPC_USER,
  rpcPass: RPC_PASS,
};

// How long to wait for a call. A node verifying blocks holds cs_main for long stretches and
// simply does not answer while it does; that is a busy node, not an absent one, and the two
// have to be told apart or the page accuses a working node of being down.
const RPC_TIMEOUT = 15000;

const BLOCKS_SHOWN = 8;
const ASSETS_SHOWN = 100;

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Why a request never got an answer. AbortSignal.timeout rejects with a TimeoutError, which
// undici may hand over directly or wrap as the cause of its own error, so both are checked.
// Anything else is a node that is not listening at all: still starting, or not running.
function classifyFetchError(e) {
  const timedOut = (e && e.name === 'TimeoutError') || (e && e.cause && e.cause.name === 'TimeoutError');
  return timedOut
    ? new RpcError('busy', `The node did not answer within ${Math.round(RPC_TIMEOUT / 1000)} seconds. It is most likely busy verifying blocks.`)
    : new RpcError('unreachable', 'The node is not answering yet.');
}

// A node that is still starting refuses every call with this code. The check sits in
// CRPCTable::execute, which runs per call, so in a batch each entry gets its own refusal and
// the batch itself succeeds. A probe has to recognise that rather than read a refused call as
// an answer about what it asked.
const RPC_IN_WARMUP = -28;

// One JSON-RPC batch: [[method, params], ...] -> replies in the same order.
async function rpcRaw(calls, timeoutMs = RPC_TIMEOUT) {
  const body = JSON.stringify(calls.map(([method, params = []], id) => ({ jsonrpc: '1.0', id, method, params })));
  let res;
  try {
    res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: RPC_AUTH },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw classifyFetchError(e);
  }
  if (res.status === 401) throw new RpcError('auth', 'The node refused the RPC credentials.');
  const text = await res.text();
  let replies;
  try { replies = JSON.parse(text); } catch { throw new RpcError('http', `RPC answered with HTTP ${res.status}.`); }
  // A node still starting answers a batch with one error object (code -28 and its init message)
  if (!Array.isArray(replies)) {
    const err = replies && replies.error;
    throw new RpcError(err ? err.code : 'http', err ? err.message : `RPC answered with HTTP ${res.status}.`);
  }
  replies.sort((a, b) => a.id - b.id);
  return replies;
}

// Throws on the first call that failed: for calls that are all expected to work.
async function rpcBatch(calls, timeoutMs) {
  return (await rpcRaw(calls, timeoutMs)).map((r) => {
    if (r.error) throw new RpcError(r.error.code, r.error.message);
    return r.result;
  });
}

// Keeps each call's own outcome: for probes, where a failure is the answer.
async function rpcSettled(calls) {
  return (await rpcRaw(calls)).map((r) =>
    (r.error
      ? { ok: false, code: r.error.code, message: String(r.error.message || '') }
      : { ok: true, value: r.result }));
}

// Warming up is not a verdict about anything. Raising it lets the endpoint answer "starting",
// which the page already knows how to show, and leaves nothing behind in the cache.
function throwIfWarmingUp(replies) {
  const warming = replies.find((r) => !r.ok && r.code === RPC_IN_WARMUP);
  if (warming) throw new RpcError(RPC_IN_WARMUP, warming.message);
}

function peerNetwork(peer) {
  if (peer.network) return peer.network;
  const addr = String(peer.addr || '');
  if (/\.onion:/.test(addr)) return 'onion';
  return addr.startsWith('[') ? 'ipv6' : 'ipv4';
}

async function status() {
  const [chain, net, peers, mempool, mining, uptime, totals] = await rpcBatch([
    ['getblockchaininfo'], ['getnetworkinfo'], ['getpeerinfo'], ['getmempoolinfo'],
    ['getmininginfo'], ['uptime'], ['getnettotals'],
  ]);
  // mediantime is the median of the last eleven blocks, not the tip's own timestamp. On a
  // chain with fast blocks it reads minutes behind, and "Latest block 8 min ago" above a list
  // of blocks saying 1 min ago is simply wrong. Ask the tip header for its own time, and keep
  // mediantime only as a fallback for the moment before there is a tip to ask about.
  const [tip] = await rpcSettled([['getblockheader', [chain.bestblockhash]]]);
  const tipTime = tip.ok ? tip.value.time : (chain.mediantime ?? chain.time ?? null);
  const warnings = [].concat(chain.warnings || [], net.warnings || []).filter(Boolean);
  // connections_in / connections_out are newer than this node: count them instead.
  const inbound = peers.filter((p) => p.inbound).length;
  // Where this node is: the public address most peers say they see it at
  const seen = new Map();
  for (const p of peers) if (p.addrlocal) seen.set(p.addrlocal, (seen.get(p.addrlocal) || 0) + 1);
  const candidates = [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a)
    .concat((net.localaddresses || []).map((a) => (a.address.includes(':') ? `[${a.address}]` : a.address)));
  let home = null;
  for (const a of candidates) if ((home = geo.placeOf(a))) break;
  return {
    state: 'running',
    chain: {
      network: chain.chain,
      blocks: chain.blocks,
      headers: chain.headers,
      progress: chain.verificationprogress,
      // initialblockdownload is not reported by every release this old
      ibd: chain.initialblockdownload ?? null,
      sizeOnDisk: chain.size_on_disk ?? null,
      pruned: chain.pruned,
      tipTime,
    },
    node: {
      version: net.subversion,
      protocol: net.protocolversion,
      uptime,
      connections: net.connections,
      inbound,
      outbound: Math.max(0, (net.connections ?? peers.length) - inbound),
      active: net.networkactive ?? true,
      localAddresses: (net.localaddresses || []).map((a) => `${a.address}:${a.port}`),
      bytesSent: totals.totalbytessent,
      bytesRecv: totals.totalbytesrecv,
      home,
    },
    mempool: { txs: mempool.size, bytes: mempool.bytes, usage: mempool.usage, maxUsage: mempool.maxmempool ?? null },
    mining: { difficulty: mining.difficulty, hashrate: mining.networkhashps },
    peers: peers.map((p) => ({
      id: p.id,
      addr: p.addr,
      network: peerNetwork(p),
      inbound: p.inbound,
      version: p.subver,
      height: p.synced_blocks ?? p.startingheight ?? null,
      ping: p.pingtime ?? null,
      since: p.conntime,
      sent: p.bytessent,
      recv: p.bytesrecv,
      place: geo.placeOf(p.addr),
    })),
    warnings,
  };
}

async function latestBlocks() {
  const [height] = await rpcBatch([['getblockcount']]);
  const heights = [];
  for (let h = height; h >= 0 && heights.length < BLOCKS_SHOWN; h--) heights.push(h);
  const hashes = await rpcBatch(heights.map((h) => ['getblockhash', [h]]));
  const headers = await rpcBatch(hashes.map((hash) => ['getblockheader', [hash]]));
  return headers.map((b) => ({ height: b.height, hash: b.hash, time: b.time, txs: b.nTx ?? null }));
}

// The four indexes EvrLight reads. There is no getindexinfo on a node this old, so each is
// probed and the reply read. Each index refuses differently, and two of them cannot simply
// be asked, so there is one reader per index rather than one rule for all four. Where a
// probe genuinely cannot decide, the answer is "unknown" with the node's own words.
const BOGUS_TXID = '0000000000000000000000000000000000000000000000000000000000000001';
// An address whose hash160 is all zeros: nobody holds the key, so it can have no history, and
// an empty answer is the index working rather than a coincidence. The version byte is part of
// the address, and a node rejects another network's outright with "Invalid address", so the
// one to ask with depends on the chain (33 on main, 111 on test and regtest).
const PROBE_ADDRESSES = {
  main: 'EH9uVaqWRxHuzJbroqzX18yxmeW8XVJyV9',
  test: 'mfWxJ45yp2SFn7UciZyNpvDKrzbhyfKrY8',
  regtest: 'mfWxJ45yp2SFn7UciZyNpvDKrzbhyfKrY8',
};
const PROBE_ASSET = 'INDEXPROBE';
// listaddressesbyasset throws its own usage text, not an error about the index, when assets
// are not active at the current height. Early in a sync that is simply too soon to ask.
const ASSETS_NOT_DEPLOYED = 'listaddressesbyasset "asset_name"';
// How far back to look for a transaction that spends something, for the spentindex probe.
// A quiet chain can go a long way with nothing but coinbase transactions, so this reaches
// much further than it sounds like it needs to. The walk is batched, so the whole range
// costs a handful of requests rather than one per block.
const SPENT_PROBE_BLOCKS = 2000;
const SPENT_PROBE_BATCH = 100;
const SPENT_PROBE_TXS = 5;
// Returned by listaddressesbyasset and listassetbalancesbyaddress, as a successful result
// rather than an error, when the node was started without -assetindex.
const ASSET_INDEX_OFF = '_This rpc call is not functional unless -assetindex is enabled';

const verdict = (name, state, message = null) => ({ name, state, message });

// getrawtransaction says which of the two it is: without the index the message names
// -txindex, with it the transaction is simply not there.
function readTxIndex(reply) {
  if (reply.ok) return verdict('txindex', 'available');
  const said = reply.message.toLowerCase();
  if (said.includes('-txindex')) return verdict('txindex', 'missing', reply.message);
  if (said.includes('no such')) return verdict('txindex', 'available');
  return verdict('txindex', 'unknown', reply.message);
}

// getaddresstxids never says "address index not enabled" to the caller. That sentence comes
// from error() inside GetAddressIndex, which writes to debug.log and returns false; what the
// RPC turns that false into is "No information available for address". An empty list means the
// index is on and the probe address is simply unused, which is the whole point of using one
// whose key cannot exist.
function readAddressIndex(reply) {
  if (reply.ok) return verdict('addressindex', 'available');
  const said = reply.message.toLowerCase();
  if (said.includes('no information available') || said.includes('not enabled')) {
    return verdict('addressindex', 'missing', reply.message);
  }
  return verdict('addressindex', 'unknown', reply.message);
}

// listaddressesbyasset does not throw when the index is off: it returns a sentence saying so
// as a successful result, before it even checks its arguments. getassetdata is no use as a
// probe, because it answers out of the asset cache whether or not -assetindex is set.
function readAssetIndex(reply) {
  if (!reply.ok) {
    return reply.message.includes(ASSETS_NOT_DEPLOYED)
      ? verdict('assetindex', 'untested',
        'Assets are not active at this height yet, so there is nothing to ask the index about until the node has synchronised further.')
      : verdict('assetindex', 'unknown', reply.message);
  }
  if (typeof reply.value === 'string') {
    return reply.value.startsWith(ASSET_INDEX_OFF)
      ? verdict('assetindex', 'missing', reply.value.replace(/^_/, ''))
      : verdict('assetindex', 'unknown', reply.value);
  }
  return verdict('assetindex', 'available');
}

// getspentinfo answers "Unable to get spent info" both when the index is off and when the
// outpoint simply is not in it, so asking about a made-up outpoint decides nothing. Asking
// about an outpoint that is certainly spent does: if the index is on, it must know of it.
function readSpentIndex(reply, outpoint) {
  if (reply.ok) return verdict('spentindex', 'available');
  if (!outpoint) return verdict('spentindex', 'unknown', reply.message);
  return verdict('spentindex', 'missing',
    `${reply.message} \u2014 asked about ${outpoint.txid}:${outpoint.index}, spent in block ${outpoint.height}.`);
}

// A transaction input from a recent block: an outpoint the chain itself proves was spent.
// Blocks are fetched a batch at a time, newest first, because most of them on a quiet chain
// hold nothing but their coinbase and are discarded without a second request.
async function findSpentOutpoint() {
  const [tip] = await rpcBatch([['getblockcount']]);
  const lowest = Math.max(1, tip - SPENT_PROBE_BLOCKS + 1);
  for (let top = tip; top >= lowest; top -= SPENT_PROBE_BATCH) {
    const heights = [];
    for (let h = top; h >= lowest && heights.length < SPENT_PROBE_BATCH; h--) heights.push(h);
    const hashes = await rpcBatch(heights.map((h) => ['getblockhash', [h]]));
    const blocks = await rpcBatch(hashes.map((hash) => ['getblock', [hash]]));
    for (const block of blocks) {
      // The first transaction in a block is the coinbase, which spends nothing.
      for (const txid of (block.tx || []).slice(1, 1 + SPENT_PROBE_TXS)) {
        const [tx] = await rpcSettled([['getrawtransaction', [txid, 1]]]);
        if (!tx.ok) continue;
        const vin = (tx.value.vin || []).find((i) => i.txid);
        if (vin) return { txid: vin.txid, index: vin.vout, height: block.height };
      }
    }
  }
  return null;
}

async function probeSpentIndex() {
  let outpoint = null;
  try {
    outpoint = await findSpentOutpoint();
  } catch (e) {
    return verdict('spentindex', 'unknown', e instanceof RpcError ? e.message : 'Could not look for a spend to test with.');
  }
  if (!outpoint) {
    // Nothing is wrong: a chain this quiet has given the probe nothing to ask about. That is
    // a different thing from an index that answered badly, and reads differently on the page.
    return verdict('spentindex', 'untested',
      `Nothing in the last ${SPENT_PROBE_BLOCKS.toLocaleString('en-US')} blocks spends anything, so there is no way to test this index yet. It will settle once the chain sees a transaction.`);
  }
  const [reply] = await rpcSettled([['getspentinfo', [outpoint]]]);
  return readSpentIndex(reply, outpoint);
}

// How long a reading is worth keeping. An index cannot be switched on without a restart and a
// reindex, so a verdict that decided something holds for a while. One that did not must not:
// otherwise a single bad moment -- a node still warming up, most of all -- is what the page
// shows for the next five minutes. "Untested" is kept, because re-walking the chain every few
// seconds to find nothing again is expensive and the answer will not have changed.
const INDEXES_TTL = 300000;
const INDEXES_TTL_RETRY = 15000;
function indexesTtl(result) {
  return result.indexes.some((ix) => ix.state === 'unknown') ? INDEXES_TTL_RETRY : INDEXES_TTL;
}

async function indexes() {
  const [chain] = await rpcSettled([['getblockchaininfo']]);
  throwIfWarmingUp([chain]);
  const probeAddress = (chain.ok && PROBE_ADDRESSES[chain.value.chain]) || PROBE_ADDRESSES.main;
  const [tx, address, asset] = await rpcSettled([
    ['getrawtransaction', [BOGUS_TXID]],
    ['getaddresstxids', [{ addresses: [probeAddress] }]],
    ['listaddressesbyasset', [PROBE_ASSET]],
  ]);
  throwIfWarmingUp([tx, address, asset]);
  return {
    indexes: [
      readTxIndex(tx),
      readAddressIndex(address),
      await probeSpentIndex(),
      readAssetIndex(asset),
    ],
  };
}

// The node's own wallet: what it holds, its addresses, and whether it is encrypted. Nothing
// here can send or sign. The few changes the page can make are in walletPost.
const ADDRESSES_SHOWN = 100;

// "none" for a wallet that was never encrypted; unlocked_until is only reported for one that was
function encryptionOf(info) {
  if (!info || !('unlocked_until' in info)) return { encryption: 'none', unlockedUntil: null };
  const until = Number(info.unlocked_until) || 0;
  return until > Date.now() / 1000
    ? { encryption: 'unlocked', unlockedUntil: until }
    : { encryption: 'locked', unlockedUntil: null };
}

// Addresses handed out by getnewaddress are in the address book, held or not; change addresses
// show up only while they hold something. EVR held now, from the unspent outputs. What an
// address has received is not shown: listreceivedbyaddress leaves out mined coins. Mined coins
// short of 100 confirmations are in no unspent list either; listtransactions has them, as
// "immature", by address.
function addressList(received, unspent, transactions) {
  const byAddress = new Map();
  const entry = (address) => {
    if (!byAddress.has(address)) byAddress.set(address, { address, evr: 0, maturing: 0 });
    return byAddress.get(address);
  };
  for (const r of received) entry(r.address);
  for (const u of unspent) entry(u.address).evr += u.amount || 0;
  for (const t of transactions) {
    if (t.category === 'immature' && t.address) entry(t.address).maturing += t.amount || 0;
  }
  const total = (a) => a.evr + a.maturing;
  return [...byAddress.values()].sort((a, b) => total(b) - total(a) || a.address.localeCompare(b.address));
}

// Mined coins mature in 100 blocks, so the last 1,000 wallet transactions hold every maturing one
// unless the wallet also took in hundreds of others in that time
const TRANSACTIONS_READ = 1000;

async function wallet() {
  const [balance, assets, info, unspent, received, transactions] = await rpcSettled([
    ['getbalance'], ['listmyassets'], ['getwalletinfo'], ['listunspent', [0]], ['listreceivedbyaddress', [0, true]],
    ['listtransactions', ['*', TRANSACTIONS_READ, 0, true]],
  ]);
  throwIfWarmingUp([balance, info]);
  if (!balance.ok && /method not found|disabled/i.test(balance.message)) {
    return { enabled: false, evr: null, assets: [], truncated: false };
  }
  const held = assets.ok && assets.value && typeof assets.value === 'object' ? assets.value : {};
  const names = Object.keys(held).sort();
  const addresses = addressList(received.ok ? received.value : [], unspent.ok ? unspent.value : [],
    transactions.ok && Array.isArray(transactions.value) ? transactions.value : []);
  return {
    enabled: true,
    evr: balance.ok ? balance.value : null,
    evrError: balance.ok ? null : balance.message,
    maturing: info.ok ? info.value.immature_balance ?? null : null,
    unconfirmed: info.ok ? info.value.unconfirmed_balance ?? null : null,
    assets: names.slice(0, ASSETS_SHOWN).map((name) => ({ name, quantity: held[name] })),
    truncated: names.length > ASSETS_SHOWN,
    total: names.length,
    addresses: addresses.slice(0, ADDRESSES_SHOWN),
    addressesTotal: addresses.length,
    ...encryptionOf(info.ok ? info.value : null),
    hasWords: info.ok ? (hasWords.get(info.value.hdseedid) ?? null) : null,
    wordsNoted: wordsNoted(),
  };
}

// Whether a wallet has 12 words, by its seed id. Nothing reports it; getmywords answers or
// refuses, so it is learned the first time the words are asked for. Older wallets have none,
// and an older wallet gets a new seed when it is encrypted, hence the seed id.
const hasWords = new Map();

// Whether the user has said the wallet's words are written down. Kept beside the settings, so
// it survives a restart (NOTED_FILE, below); without a settings folder the page keeps asking.
function wordsNoted() {
  if (!NOTED_FILE) return null;
  try { fs.accessSync(NOTED_FILE); return true; } catch { return false; }
}
function setWordsNoted() {
  if (NOTED_FILE) fs.writeFileSync(NOTED_FILE, `${new Date().toISOString()}\n`, { mode: 0o644 });
}

// How long an unlock lasts. The last one is "until the node restarts", which an EvrLight seller
// left running needs: the node forgets the unlock at every start in any case.
const UNLOCK_SECONDS = [600, 3600, 86400, 100_000_000];
const MIN_PASSPHRASE = 8;
const NO_WORDS = /doesn't have 12 words/;
const RPC_PASSPHRASE_INCORRECT = -14;

const isText = (v, max = 1024) => typeof v === 'string' && v.length > 0 && v.length <= max;

// Each returns [status, body]. A passphrase is passed to the node and dropped: never logged,
// stored or sent back.
const WALLET_ACTIONS = {
  async address() {
    const [address] = await rpcBatch([['getnewaddress']]);
    return [200, { address }];
  },

  async unlock({ passphrase, seconds }) {
    if (!isText(passphrase)) return [400, { error: 'Enter the wallet passphrase.' }];
    if (!UNLOCK_SECONDS.includes(seconds)) return [400, { error: 'Choose how long to keep it unlocked.' }];
    await rpcBatch([['walletpassphrase', [passphrase, seconds]]]);
    return [200, { ok: true }];
  },

  async lock() {
    await rpcBatch([['walletlock']]);
    return [200, { ok: true }];
  },

  // The node stops once the wallet is encrypted; its entrypoint starts it again. A 12-word
  // wallet keeps its words. An older one gets a new seed, which only the wallet file holds.
  async encrypt({ passphrase }) {
    if (!isText(passphrase) || passphrase.length < MIN_PASSPHRASE) {
      return [400, { error: `The passphrase needs at least ${MIN_PASSPHRASE} characters.` }];
    }
    const [info] = await rpcBatch([['getwalletinfo']]);
    const words = hasWords.get(info.hdseedid);
    await rpcBatch([['encryptwallet', [passphrase]]]);
    return [200, { ok: true, newSeed: words === false }];
  },

  async passphrase({ old, passphrase }) {
    if (!isText(old)) return [400, { error: 'Enter the current passphrase.' }];
    if (!isText(passphrase) || passphrase.length < MIN_PASSPHRASE) {
      return [400, { error: `The new passphrase needs at least ${MIN_PASSPHRASE} characters.` }];
    }
    await rpcBatch([['walletpassphrasechange', [old, passphrase]]]);
    return [200, { ok: true }];
  },

  // An encrypted wallet shows its words only for its passphrase. Checking it means unlocking:
  // an unlocked wallet keeps the time it had left, and a locked one is locked again at once.
  async words({ passphrase }) {
    const [info] = await rpcBatch([['getwalletinfo']]);
    const { encryption, unlockedUntil } = encryptionOf(info);
    let relock = false;
    if (encryption !== 'none') {
      if (!isText(passphrase)) return [400, { error: 'Enter the wallet passphrase.' }];
      const left = unlockedUntil ? Math.max(1, Math.ceil(unlockedUntil - Date.now() / 1000)) : 60;
      await rpcBatch([['walletpassphrase', [passphrase, left]]]);
      relock = encryption === 'locked';
    }
    try {
      const [reply] = await rpcSettled([['getmywords']]);
      if (!reply.ok) {
        if (NO_WORDS.test(reply.message)) hasWords.set(info.hdseedid, false);
        throw new RpcError(reply.code, reply.message);
      }
      hasWords.set(info.hdseedid, true);
      const words = reply.value;
      return [200, { words: String(words.word_list || '').trim().split(/\s+/), passphrase: words.passphrase || null }];
    } finally {
      if (relock) await rpcSettled([['walletlock']]);
    }
  },

  async noted() {
    setWordsNoted();
    return [200, { ok: true }];
  },
};

// What the node says, in the page's words where they help
function walletError(e) {
  if (e.code === RPC_PASSPHRASE_INCORRECT) return 'That is not the wallet\'s passphrase.';
  if (e.code === -12) return 'The wallet has run out of new addresses while locked. Unlock it, and it makes more.';
  if (NO_WORDS.test(e.message)) {
    return 'This wallet was not made from 12 words, so there are none to show. Its backup is the wallet file itself.';
  }
  return e.message;
}

// Charts: the headers of the last 7 days, read once and then extended as blocks arrive
const SPACING = 60; // one block a minute
const DAY = 86400;
const KEEP = 7 * DAY;
const RANGES = { '24h': { span: DAY, bucket: 1800 }, '7d': { span: 7 * DAY, bucket: 7200 } };
const CHUNK = 1000;
let history = []; // [{height, hash, time, diff}] by height
let syncing = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readHeaders(from, to) {
  const heights = [];
  for (let h = from; h <= to; h++) heights.push(h);
  const hashes = await rpcBatch(heights.map((h) => ['getblockhash', [h]]), 60000);
  const headers = await rpcBatch(hashes.map((hash) => ['getblockheader', [hash]]), 60000);
  return headers.map((b) => ({ height: b.height, hash: b.hash, time: b.time, diff: b.difficulty }));
}

async function syncHistory() {
  const [tip] = await rpcBatch([['getblockcount']]);
  // A reorg replaced the newest blocks: drop them and read them again
  while (history.length) {
    const last = history[history.length - 1];
    const [hash] = last.height <= tip ? await rpcBatch([['getblockhash', [last.height]]]) : [null];
    if (hash === last.hash) break;
    history.splice(Math.max(0, history.length - 100));
  }
  const next = history.length ? history[history.length - 1].height + 1 : tip + 1;
  if (tip - next > KEEP / SPACING) history = []; // more than 7 days of blocks behind: start again
  for (let h = history.length ? next : tip + 1; h <= tip; h += CHUNK) {
    history.push(...await readHeaders(h, Math.min(tip, h + CHUNK - 1)));
  }
  // Back to 7 days before the tip, a chunk at a time so the shorter range is ready first. The
  // chart's first bucket starts at a bucket boundary up to one bucket earlier, plus an hour for
  // block times that run behind the clock.
  const keepFrom = () => (history.length ? history[history.length - 1].time - KEEP - RANGES['7d'].bucket : 0);
  if (!history.length) history = await readHeaders(Math.max(0, tip - CHUNK + 1), tip);
  while (history[0].height > 0 && history[0].time > keepFrom()) {
    const to = history[0].height - 1;
    history.unshift(...await readHeaders(Math.max(0, to - CHUNK + 1), to));
  }
  const cut = history.findIndex((p) => p.time >= keepFrom() - 3600);
  if (cut > 0) history.splice(0, cut);
}

function refreshHistory() {
  if (!syncing) syncing = syncHistory().finally(() => { syncing = null; });
  return syncing;
}

async function charts(rangeName) {
  const [chain] = await rpcBatch([['getblockchaininfo']]);
  if (chain.initialblockdownload || chain.blocks < chain.headers - 1) return { state: 'syncing' };
  // The first read of 7 days takes a while; answer with what is there after a few seconds
  const done = await Promise.race([refreshHistory().then(() => true, () => false), sleep(4000).then(() => false)]);
  const { span, bucket } = RANGES[rangeName];
  // Whole buckets only, ending at the last boundary before now
  const end = Math.floor(Date.now() / 1000 / bucket) * bucket;
  const start = end - span;
  const covered = history.length > 0 && (done || history[0].time <= start || history[0].height === 0);
  if (!covered) {
    const reached = history.length ? end - history[0].time : 0;
    return { state: 'loading', progress: Math.max(0, Math.min(0.99, reached / span)) };
  }
  const buckets = [];
  for (let t = start; t < end; t += bucket) buckets.push({ t, blocks: 0, work: 0, diff: 0 });
  for (const p of history) {
    if (p.time < start || p.time >= end) continue;
    const b = buckets[Math.floor((p.time - start) / bucket)];
    b.blocks++;
    b.work += p.diff * 2 ** 32; // work of a block at difficulty 1 is 2^32 hashes
    b.diff += p.diff;
  }
  return {
    state: 'running',
    range: rangeName,
    bucket,
    targetSpacing: SPACING,
    buckets: buckets.map((b) => ({
      t: b.t, blocks: b.blocks, hashrate: b.work / bucket, difficulty: b.blocks ? b.diff / b.blocks : null,
    })),
  };
}

// Settings page: writes SETTINGS_DIR/settings.conf, which the node image reads at each start,
// then stops the node over RPC; its entrypoint starts it again with the new settings. The
// indexes are not here: EvrLight needs all four, so the node image keeps them on.
const SETTINGS_DIR = process.env.SETTINGS_DIR || '';
const SETTINGS_FILE = SETTINGS_DIR && path.join(SETTINGS_DIR, 'settings.conf');
const NOTED_FILE = SETTINGS_DIR && path.join(SETTINGS_DIR, 'wallet-words-noted');
// Only requests from these may change settings: comma-separated host names, or `gateway` for the
// container's default gateway. On umbrelOS the proxy with the login runs on the host, so its
// requests arrive from the gateway; other containers on the shared network connect from their
// own addresses, without the login.
const TRUSTED_PROXY = (process.env.TRUSTED_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean);
const MEMORY_MIB = Math.floor(os.totalmem() / 2 ** 20);
const SETTINGS = [
  { key: 'listen', bool: true, def: 1 },
  { key: 'maxconnections', min: 8, max: 1000, def: 125 },
  { key: 'maxuploadtarget', min: 0, max: 10_000_000, def: 0 },
  { key: 'blocksonly', bool: true, def: 0 },
  // The node image's user.conf starts at 1000 MiB
  { key: 'dbcache', min: 100, max: Math.max(1000, Math.floor(MEMORY_MIB / 2)), def: 1000 },
  { key: 'maxmempool', min: 5, max: 2000, def: 300 },
];

function readSettings() {
  const values = Object.fromEntries(SETTINGS.map((s) => [s.key, s.def]));
  let saved = false;
  try {
    for (const line of fs.readFileSync(SETTINGS_FILE, 'utf8').split('\n')) {
      const m = /^([a-z]+)=(\d+)$/.exec(line.trim());
      if (m && m[1] in values) values[m[1]] = Number(m[2]);
    }
    saved = true;
  } catch { /* not saved yet: the defaults apply */ }
  return { values, saved };
}

function settingsInfo() {
  if (!SETTINGS_FILE) return { enabled: false };
  const { values, saved } = readSettings();
  return {
    enabled: true,
    saved,
    values,
    limits: Object.fromEntries(SETTINGS.map((s) => [s.key, s.bool ? { bool: true, def: s.def } : { min: s.min, max: s.max, def: s.def }])),
    memoryMib: MEMORY_MIB,
  };
}

// Returns an error message, or null after the settings are written and the node told to stop
async function saveSettings(input) {
  if (!input || typeof input !== 'object') return 'Expected the settings as JSON.';
  const lines = ['# Written by the dashboard\'s Settings page. Read by the node at each start.'];
  for (const s of SETTINGS) {
    const v = input[s.key];
    if (s.bool ? v !== 0 && v !== 1 : !Number.isInteger(v) || v < s.min || v > s.max) {
      return s.bool ? `${s.key} must be on or off.` : `${s.key} must be a whole number from ${s.min} to ${s.max}.`;
    }
    lines.push(`${s.key}=${v}`);
  }
  const tmp = `${SETTINGS_FILE}.tmp`;
  try {
    fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o644 });
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') return `The settings folder cannot be written (${SETTINGS_DIR}). Restarting the app fixes this.`;
    throw e;
  }
  await rpcBatch([['stop']]);
  return null;
}

// The IPv4 default gateway, from the kernel's routing table (little-endian hex)
function defaultGateway() {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const [, dest, gw] = line.trim().split(/\s+/);
      if (dest === '00000000' && gw && gw !== '00000000') {
        const n = parseInt(gw, 16);
        return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].join('.');
      }
    }
  } catch { /* not Linux */ }
  return null;
}

async function trustedClient(req) {
  if (!TRUSTED_PROXY.length) return true;
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  for (const name of TRUSTED_PROXY) {
    if (name === 'gateway') {
      if (peer === defaultGateway()) return true;
      continue;
    }
    try {
      const addrs = await dns.lookup(name, { all: true });
      if (addrs.some((a) => a.address.replace(/^::ffff:/, '') === peer)) return true;
    } catch { /* not on this network */ }
  }
  return false;
}

// The body of a POST that changes something, or undefined once a refusal has been sent. A form
// on another site cannot send JSON, and a script there is stopped by the Origin check; other
// containers on the Umbrel's network are stopped by the trusted-proxy check.
async function trustedJson(req, res, what) {
  const origin = req.headers.origin;
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')
      || (origin && (() => { try { return new URL(origin).host !== req.headers.host; } catch { return true; } })())) {
    sendJson(res, 403, { error: 'Refused.' });
    return undefined;
  }
  if (!await trustedClient(req)) {
    sendJson(res, 403, { error: `${what} only through the app's own page.` });
    return undefined;
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) {
      sendJson(res, 413, { error: 'Too large.' });
      return undefined;
    }
  }
  try { return JSON.parse(body); } catch { return null; }
}

async function settingsPost(req, res) {
  if (!SETTINGS_FILE) return sendJson(res, 404, { error: 'Settings are not enabled.' });
  const input = await trustedJson(req, res, 'Settings can be changed');
  if (input === undefined) return;
  try {
    const error = await saveSettings(input);
    sendJson(res, error ? 400 : 200, error ? { error } : { ok: true });
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: e instanceof RpcError ? `Saved, but the node could not be restarted: ${e.message}` : 'The settings could not be saved.' });
  }
}

// One wallet change at a time: two at once (an unlock while the words are read, say) could
// leave the wallet locked or unlocked other than as asked.
let walletBusy = false;

async function walletPost(req, res, name) {
  const action = Object.hasOwn(WALLET_ACTIONS, name) ? WALLET_ACTIONS[name] : null;
  if (!action) return sendJson(res, 404, { error: 'Not found.' });
  const input = await trustedJson(req, res, 'The wallet can be changed');
  if (input === undefined) return;
  if (walletBusy) return sendJson(res, 409, { error: 'Another wallet change is still running. Try again in a moment.' });
  walletBusy = true;
  try {
    const [code, body] = await action(input && typeof input === 'object' ? input : {});
    sendJson(res, code, body);
  } catch (e) {
    if (e instanceof RpcError) {
      // Each wrong guess costs a second, on top of the node's own key stretching
      if (e.code === RPC_PASSPHRASE_INCORRECT) await sleep(1000);
      sendJson(res, 400, { error: walletError(e) });
    } else {
      console.error(`wallet ${name}: ${e && e.name}`);
      sendJson(res, 500, { error: 'Internal error.' });
    }
  } finally {
    walletBusy = false;
    cachedWallet.invalidate();
  }
}

// Live updates: one long-poll on the node for every open page, passed on as server-sent events
const clients = new Set();
const MAX_CLIENTS = 64;

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// The tip as waitfornewblock last gave it. That call reads its own lock, not cs_main, so it
// answers while a syncing node holds cs_main for tens of seconds and every other call waits.
let liveTip = null;

async function watchBlocks() {
  let tip = null;
  for (;;) {
    try {
      // Returns when the tip changes, or with the current tip after 30 s. Evrmore's version takes
      // no block hash, so a block found between two calls is noticed at the next return. The
      // first call returns at once, without cs_main, which getbestblockhash would need.
      const [block] = await rpcBatch([['waitfornewblock', [tip ? 30000 : 1]]], 45000);
      // A node that has not yet announced a tip reports a hash of zeros
      if (block && block.hash && /[1-9a-f]/.test(block.hash)) liveTip = { height: block.height, hash: block.hash, at: Date.now() };
      if (!tip && block) { tip = block.hash; continue; }
      if (block && block.hash && block.hash !== tip) {
        tip = block.hash;
        cachedStatus.invalidate();
        cachedBlocks.invalidate();
        for (const c of Object.values(cachedCharts)) c.invalidate();
        broadcast('block', { height: block.height, hash: block.hash });
      }
      // While syncing blocks arrive many times a second; one event a second is plenty
      await sleep(1000);
    } catch {
      tip = null;
      await sleep(5000);
    }
  }
}

function events(req, res) {
  if (clients.size >= MAX_CLIENTS) return send(res, 503, 'text/plain', 'Too many open pages');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    ...SECURITY_HEADERS,
  });
  res.write('retry: 5000\n\n');
  clients.add(res);
  // Proxies close connections that stay silent for too long
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

// Repeated page loads and several open tabs share one RPC round per interval. The lifetime
// may be a function of the result, for answers that are worth keeping only if they decided
// something; callers that arrive while a round is in flight share it whatever it turns out to
// be. A thrown error is never kept.
function cached(fn, ms) {
  const lifetime = typeof ms === 'function' ? ms : () => ms;
  let at = 0;
  let live = 0;
  let pending = null;
  const get = () => {
    if (pending && Date.now() - at < live) return pending;
    at = Date.now();
    live = Infinity;
    pending = fn().then(
      (value) => { live = lifetime(value); return value; },
      // Both: the in-flight lifetime set above would otherwise outlive the round that failed.
      (e) => { at = 0; live = 0; throw e; },
    );
    return pending;
  };
  // A new block makes the cached round out of date
  get.invalidate = () => { at = 0; live = 0; };
  return get;
}
const cachedStatus = cached(status, 2000);

// The last full reading, for a page that opens while the node is too busy to give one
let lastStatus = null;
const STATUS_PATIENCE = 3000;

// /api/status. A node verifying blocks can take tens of seconds to answer. Once a reading is
// in hand, the page gets that one (marked busy, with the live height) after a few seconds
// instead of a blank page; the slow round carries on and replaces it when it lands.
async function statusApi() {
  const round = cachedStatus().then((s) => { lastStatus = { status: s, at: Date.now() }; return s; });
  if (!lastStatus) return round;
  const timer = sleep(STATUS_PATIENCE).then(() => null);
  const s = await Promise.race([round, timer]);
  round.catch(() => {}); // still running; its failure is reported by the next request
  if (s) return s;
  throw new RpcError('busy', 'The node is busy verifying blocks and has not answered yet.');
}

// For the home-screen widgets: a fresh reading, or while the node is busy the last one with the
// live height
async function widgetStatus() {
  try {
    return await statusApi();
  } catch (e) {
    if (!(e instanceof RpcError && e.code === 'busy' && lastStatus)) throw e;
    const s = lastStatus.status;
    return liveTip ? { ...s, chain: { ...s.chain, blocks: Math.max(s.chain.blocks, liveTip.height) } } : s;
  }
}
const cachedBlocks = cached(latestBlocks, 5000);
const cachedIndexes = cached(indexes, indexesTtl);
const cachedWallet = cached(wallet, 5000);
const cachedCharts = Object.fromEntries(Object.keys(RANGES).map((r) => [r, cached(() => charts(r), 5000)]));

// Widgets for the umbrelOS home screen. umbreld fetches these on the app network and draws
// them; `text` and `subtext` of a four-stats item are a value and its unit. Node facts only:
// a wallet balance on the home screen is more exposure than this page needs to create.
function splitUnits(n, units, step) {
  let i = 0;
  while (n >= step && i < units.length - 1) { n /= step; i++; }
  return { text: i === 0 || n >= 100 ? String(Math.round(n)) : n.toFixed(1), subtext: units[i] };
}
const bytesItem = (n) => splitUnits(n || 0, ['B', 'kB', 'MB', 'GB', 'TB'], 1000);
const hashItem = (n) => splitUnits(n || 0, ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s'], 1000);

async function widgetStats() {
  let s;
  try { s = await widgetStatus(); } catch { s = null; }
  const ok = s && s.state === 'running';
  const dash = { text: '–', subtext: '' };
  return {
    type: 'four-stats',
    refresh: '5s',
    link: '',
    items: [
      { title: 'Connections', ...(ok ? { text: String(s.node.connections), subtext: 'peers' } : dash) },
      { title: 'Mempool', ...(ok ? bytesItem(s.mempool.bytes) : dash) },
      { title: 'Hashrate', ...(ok ? hashItem(s.mining.hashrate) : dash) },
      { title: 'Block', ...(ok ? { text: String(s.chain.blocks), subtext: s.chain.network } : dash) },
    ],
  };
}

async function widgetSync() {
  const widget = (text, progress, progressLabel) =>
    ({ type: 'text-with-progress', refresh: '2s', link: '', title: 'Blockchain sync', text, progress, progressLabel });
  let s;
  try { s = await widgetStatus(); } catch (e) {
    s = e instanceof RpcError ? { state: e.code === -28 || e.code === 'unreachable' ? 'starting' : e.code === 'busy' ? 'busy' : 'error', message: e.message } : null;
  }
  // Busy with no reading yet: a node that started mid-sync
  if (s && s.state === 'busy') return widget('Syncing', 0, liveTip ? `Block ${liveTip.height.toLocaleString('en-US')}` : 'Busy verifying blocks');
  if (!s || s.state === 'error') return widget('Error', 0, s ? s.message : 'Internal error.');
  if (s.state === 'starting') {
    const m = /(\d+)%\s*$/.exec(s.message || '');
    return widget('Starting', m ? Number(m[1]) / 100 : 0, (s.message || '').replace(/\s*\d+%\s*$/, ''));
  }
  const { blocks, headers, ibd, progress } = s.chain;
  if (ibd === false && blocks >= headers - 1) return widget('100%', 1, 'Synced');
  if (ibd === null && blocks >= headers && headers > 0) return widget('100%', 1, 'Synced');
  // Floored so it never reads 100% before the tip
  const pct = Math.floor((progress || 0) * 10000) / 100;
  return widget(`${pct}%`, pct / 100, `Block ${blocks.toLocaleString('en-US')} of ${headers.toLocaleString('en-US')}`);
}

const PUBLIC = path.join(__dirname, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
};
// Only the files present at start are served; nothing outside public/ can be named in a URL
const FILES = new Map();
(function collect(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else FILES.set('/' + path.relative(PUBLIC, full).split(path.sep).join('/'), full);
  }
})(PUBLIC);

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, { 'Content-Type': type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

function sendJson(res, code, value) {
  send(res, code, 'application/json; charset=utf-8', JSON.stringify(value), { 'Cache-Control': 'no-store' });
}

async function api(res, fn) {
  try {
    sendJson(res, 200, await fn());
  } catch (e) {
    if (e instanceof RpcError) {
      // Three different things, and the page shows each of them differently: a node that has
      // not finished starting, one that is alive but too busy to answer, and a real failure.
      // A busy node still says how far it has got, through the block watcher.
      const state = e.code === RPC_IN_WARMUP || e.code === 'unreachable' ? 'starting'
        : e.code === 'busy' ? 'busy'
          : 'error';
      const busy = state === 'busy';
      const tip = busy && liveTip ? { height: liveTip.height, at: liveTip.at } : undefined;
      const last = busy && fn === statusApi && lastStatus ? lastStatus : undefined;
      sendJson(res, 200, { state, message: e.message, tip, last: last && last.status, lastAt: last && last.at });
    } else {
      console.error(e);
      sendJson(res, 500, { state: 'error', message: 'Internal error.' });
    }
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/api/settings') return settingsPost(req, res);
  if (req.method === 'POST' && url.pathname.startsWith('/api/wallet/')) return walletPost(req, res, url.pathname.slice(12));
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed');
  if (url.pathname === '/api/settings') return sendJson(res, 200, settingsInfo());
  if (url.pathname === '/api/events') return events(req, res);
  if (url.pathname === '/api/charts') return api(res, cachedCharts[url.searchParams.get('range')] || cachedCharts['24h']);
  if (url.pathname === '/api/status') return api(res, statusApi);
  if (url.pathname === '/api/blocks') return api(res, cachedBlocks);
  if (url.pathname === '/api/indexes') return api(res, cachedIndexes);
  if (url.pathname === '/api/wallet') return api(res, cachedWallet);
  if (url.pathname === '/api/connect') return sendJson(res, 200, CONNECT);
  if (url.pathname === '/api/widget/stats') return widgetStats().then((w) => sendJson(res, 200, w));
  if (url.pathname === '/api/widget/sync') return widgetSync().then((w) => sendJson(res, 200, w));
  const file = FILES.get(url.pathname === '/' ? '/index.html' : url.pathname);
  if (!file) return send(res, 404, 'text/plain', 'Not found');
  const type = TYPES[path.extname(file)] || 'application/octet-stream';
  // Page code is revalidated so an updated image takes effect at once; fonts and logos rarely change
  const cache = /\.(ttf|svg)$|globe-land\.json$/.test(file) ? 'public, max-age=86400' : 'no-cache';
  send(res, 200, type, fs.readFileSync(file), { 'Cache-Control': cache });
});

// Required by the tests, which exercise the pure parts without binding a port.
if (require.main === module) {
  // Started as root (the Umbrel app does this), only to hand the settings folder to the user the
  // server runs as: an app update has Docker create a new folder, owned by root. Then drops to it.
  if (process.getuid && process.getuid() === 0) {
    const [uid, gid] = (process.env.RUN_AS || '1000:1000').split(':').map(Number);
    if (SETTINGS_DIR) {
      fs.mkdirSync(SETTINGS_DIR, { recursive: true });
      fs.chownSync(SETTINGS_DIR, uid, gid);
      try { fs.chownSync(SETTINGS_FILE, uid, gid); } catch { /* not saved yet */ }
    }
    process.setgroups([]);
    process.setgid(gid);
    process.setuid(uid);
  }
  server.listen(PORT, () => console.log(`Evrmore Core dashboard on port ${PORT}, node RPC at ${RPC_URL}`));
  watchBlocks();
  // Node as PID 1 ignores SIGTERM unless told otherwise; nothing here needs flushing
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
}

module.exports = {
  readTxIndex, readAddressIndex, readAssetIndex, readSpentIndex,
  throwIfWarmingUp, indexesTtl, cached, classifyFetchError, peerNetwork, splitUnits, server,
  encryptionOf, addressList,
};
