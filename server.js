'use strict';
// Dashboard for an Evrmore Core node. Serves the page in public/ and a small JSON API built
// from read-only RPC calls. The browser never talks to the node: only the calls below are made,
// none of which can spend, sign or move anything.
//
// Evrmore Core descends from a Bitcoin Core around 0.16, so several fields a modern node
// reports are missing here: connections_in/out, peer connection_type and peer network all
// arrived later. They are derived from getpeerinfo instead of shown as blanks.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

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

const BLOCKS_SHOWN = 8;
const ASSETS_SHOWN = 100;

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// One JSON-RPC batch: [[method, params], ...] -> replies in the same order.
async function rpcRaw(calls) {
  const body = JSON.stringify(calls.map(([method, params = []], id) => ({ jsonrpc: '1.0', id, method, params })));
  let res;
  try {
    res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: RPC_AUTH },
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new RpcError('unreachable', 'The node is not answering yet.');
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
async function rpcBatch(calls) {
  return (await rpcRaw(calls)).map((r) => {
    if (r.error) throw new RpcError(r.error.code, r.error.message);
    return r.result;
  });
}

// Keeps each call's own outcome: for probes, where a failure is the answer.
async function rpcSettled(calls) {
  return (await rpcRaw(calls)).map((r) =>
    (r.error ? { ok: false, message: String(r.error.message || '') } : { ok: true, value: r.result }));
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
  const warnings = [].concat(chain.warnings || [], net.warnings || []).filter(Boolean);
  // connections_in / connections_out are newer than this node: count them instead.
  const inbound = peers.filter((p) => p.inbound).length;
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
      tipTime: chain.mediantime ?? chain.time ?? null,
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

// The four indexes EvrLight reads. There is no getindexinfo on a node this old, so each one
// is probed with a harmless call and judged by what comes back. Three answers, not two: a
// message that does not clearly say an index is off is reported as unknown with the node's
// own words, rather than guessed at.
const INDEX_PROBES = [
  ['txindex', 'getrawtransaction', ['0000000000000000000000000000000000000000000000000000000000000001']],
  ['addressindex', 'getaddresstxids', [{ addresses: ['mfWxJ45yp2SFn7UciZyNpvDKrzbhyfKrY8'] }]],
  ['spentindex', 'getspentinfo', [{ txid: '0000000000000000000000000000000000000000000000000000000000000001', index: 0 }]],
  ['assetindex', 'getassetdata', ['EVRLIGHT_INDEX_PROBE_DOES_NOT_EXIST']],
];

function indexVerdict(name, reply) {
  if (reply.ok) return { name, state: 'available', message: null };
  const said = reply.message.toLowerCase();
  // "Address index not enabled", "Spent index not enabled", "Use -txindex", "-assetindex"
  if (said.includes('not enabled') || said.includes('-txindex') || said.includes('-assetindex')) {
    return { name, state: 'missing', message: reply.message };
  }
  // The probe asked for something that does not exist; being told so means the index answered.
  if (said.includes('no such') || said.includes('not found') || said.includes("doesn't exist") || said.includes('does not exist')) {
    return { name, state: 'available', message: null };
  }
  return { name, state: 'unknown', message: reply.message };
}

async function indexes() {
  const replies = await rpcSettled(INDEX_PROBES.map(([, method, params]) => [method, params]));
  return { indexes: INDEX_PROBES.map(([name], i) => indexVerdict(name, replies[i])) };
}

// The node's own wallet: what it holds, never how to spend it. No key, seed, private key or
// address-with-balance listing is read, and nothing here can move funds.
async function wallet() {
  const [balance, assets] = await rpcSettled([['getbalance'], ['listmyassets']]);
  if (!balance.ok && /method not found|disabled/i.test(balance.message)) {
    return { enabled: false, evr: null, assets: [], truncated: false };
  }
  const held = assets.ok && assets.value && typeof assets.value === 'object' ? assets.value : {};
  const names = Object.keys(held).sort();
  return {
    enabled: true,
    evr: balance.ok ? balance.value : null,
    evrError: balance.ok ? null : balance.message,
    assets: names.slice(0, ASSETS_SHOWN).map((name) => ({ name, quantity: held[name] })),
    truncated: names.length > ASSETS_SHOWN,
    total: names.length,
  };
}

// Repeated page loads and several open tabs share one RPC round per interval
function cached(fn, ms) {
  let at = 0;
  let pending = null;
  return () => {
    if (pending && Date.now() - at < ms) return pending;
    at = Date.now();
    pending = fn().catch((e) => { at = 0; throw e; });
    return pending;
  };
}
const cachedStatus = cached(status, 2000);
const cachedBlocks = cached(latestBlocks, 5000);
const cachedIndexes = cached(indexes, 30000);
const cachedWallet = cached(wallet, 5000);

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
  try { s = await cachedStatus(); } catch { s = null; }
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
  try { s = await cachedStatus(); } catch (e) {
    s = e instanceof RpcError ? { state: e.code === -28 || e.code === 'unreachable' ? 'starting' : 'error', message: e.message } : null;
  }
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
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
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
      const starting = e.code === -28 || e.code === 'unreachable';
      sendJson(res, 200, { state: starting ? 'starting' : 'error', message: e.message });
    } else {
      console.error(e);
      sendJson(res, 500, { state: 'error', message: 'Internal error.' });
    }
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed');
  if (url.pathname === '/api/status') return api(res, cachedStatus);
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
  const cache = /\.(ttf|svg)$/.test(file) ? 'public, max-age=86400' : 'no-cache';
  send(res, 200, type, fs.readFileSync(file), { 'Cache-Control': cache });
});

// Required by the tests, which exercise the pure parts without binding a port.
if (require.main === module) {
  server.listen(PORT, () => console.log(`Evrmore Core dashboard on port ${PORT}, node RPC at ${RPC_URL}`));
  // Node as PID 1 ignores SIGTERM unless told otherwise; nothing here needs flushing
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
}

module.exports = { indexVerdict, peerNetwork, splitUnits, server };
