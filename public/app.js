'use strict';

const $ = (id) => document.getElementById(id);
const STATUS_MS = 5000;
const BLOCKS_MS = 15000;
const INDEX_MS = 60000;
const WALLET_MS = 15000;
const NETWORK_NAMES = { main: '', test: 'Testnet', regtest: 'Regtest' };

const fmtInt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));

function fmtUnits(n, units, step) {
  if (n == null || !isFinite(n)) return '–';
  let i = 0;
  while (Math.abs(n) >= step && i < units.length - 1) { n /= step; i++; }
  return `${n.toFixed(i === 0 ? 0 : n < 10 ? 2 : n < 100 ? 1 : 0)} ${units[i]}`;
}
const fmtBytes = (n) => fmtUnits(n, ['B', 'kB', 'MB', 'GB', 'TB'], 1000);
const fmtHash = (n) => fmtUnits(n, ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s'], 1000);

// Evrmore quantities carry up to eight decimals; trailing zeros are noise.
function fmtQuantity(n) {
  if (n == null || !isFinite(n)) return '–';
  const whole = Math.trunc(Math.abs(n));
  const text = Number(n).toFixed(8).replace(/\.?0+$/, '');
  const [intPart, frac] = text.split('.');
  const grouped = Number(intPart).toLocaleString('en-US');
  return frac ? `${grouped}.${frac}` : (whole === 0 && n !== 0 ? text : grouped);
}

function fmtDifficulty(n) {
  if (n == null) return '–';
  if (n >= 1000) return fmtInt(Math.round(n));
  if (n < 0.001) return Number(n).toExponential(3);
  return String(Number(n.toPrecision(5)));
}

function fmtDuration(s) {
  if (s == null) return '–';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtAgo(unix) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - unix));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function setPill(kind, text) {
  const pill = $('pill');
  pill.className = `pill pill-${kind}`;
  pill.textContent = text;
}

function setBar(fraction) {
  const fill = $('bar-fill');
  if (fraction == null) { fill.classList.add('indeterminate'); fill.style.width = ''; return; }
  fill.classList.remove('indeterminate');
  fill.style.width = `${Math.min(100, Math.max(0, fraction * 100))}%`;
}

async function getJson(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function row(cells) {
  const tr = document.createElement('tr');
  for (const [text, cls] of cells) {
    const td = document.createElement('td');
    td.textContent = text;
    if (cls) td.className = cls;
    tr.append(td);
  }
  return tr;
}

function placeholder(tbody, span, text) {
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = span;
  td.className = 'muted';
  td.textContent = text;
  tr.append(td);
  tbody.replaceChildren(tr);
}

// While the node starts, RPC returns its start-up message; a trailing "N%" drives the bar
function showStarting(message) {
  setPill('wait', 'Starting');
  $('sync-label').textContent = 'Starting';
  const m = /(\d+)%\s*$/.exec(message || '');
  $('sync-pct').textContent = m ? `${m[1]}%` : '…';
  setBar(m ? Number(m[1]) / 100 : null);
  $('sync-note').textContent = lastUpdate
    ? `${message || 'The node is starting.'} The figures below are from ${timeOf(lastUpdate)}.`
    : (message || 'The node is starting.');
}

function showError(message) {
  setPill('bad', 'Error');
  $('sync-note').textContent = message;
  setBar(0);
}

// A node that is busy verifying blocks stops answering for a while. It is neither starting nor
// broken, and the figures already on the page are no longer current. Saying when they are from,
// and dimming them, is the difference between a stale dashboard and a dishonest one.
function showBusy(message) {
  if (!lastUpdate) return showStarting(message);
  setPill('wait', 'Busy');
  $('sync-note').textContent = `${message} The figures below are from ${timeOf(lastUpdate)}.`;
}

function renderStatus(s) {
  const { chain, node, mempool, mining } = s;
  // initialblockdownload is not reported by every release this old; fall back to the heights.
  const synced = chain.ibd === null ? chain.headers > 0 && chain.blocks >= chain.headers : !chain.ibd && chain.blocks >= chain.headers - 1;
  const net = NETWORK_NAMES[chain.network] ?? chain.network;

  $('version').textContent = `${node.version.replace(/^\/|\/$/g, '').replace(':', ' ')}`;
  $('network').hidden = !net;
  $('network').textContent = net;

  if (!node.active) setPill('bad', 'Network off');
  else if (node.connections === 0) setPill('wait', 'No peers');
  else if (synced) setPill('ok', 'Synchronised');
  else setPill('sync', 'Synchronising');

  const pct = synced ? 100 : (chain.progress || 0) * 100;
  $('sync-label').textContent = 'Synchronisation';
  $('sync-pct').textContent = synced ? '100%' : `${pct >= 99.99 ? 99.99 : pct.toFixed(2)}%`;
  setBar(synced ? 1 : chain.progress);
  $('height').textContent = fmtInt(chain.blocks);
  $('height-of').textContent = synced ? 'Up to date' : `of ${fmtInt(chain.headers)} headers`;
  $('sync-note').textContent = chain.tipTime
    ? (synced
      ? `Latest block ${fmtAgo(chain.tipTime)}.`
      : `Verifying blocks. The latest block so far is from ${new Date(chain.tipTime * 1000).toLocaleDateString()}.`)
    : 'Verifying blocks.';

  $('peers').textContent = fmtInt(node.connections);
  $('peers-split').textContent = `${fmtInt(node.inbound)} in · ${fmtInt(node.outbound)} out`;
  $('mempool').textContent = `${fmtInt(mempool.txs)} tx`;
  $('mempool-size').textContent = mempool.maxUsage
    ? `${fmtBytes(mempool.usage)} of ${fmtBytes(mempool.maxUsage)} used`
    : `${fmtBytes(mempool.usage)} used`;
  $('disk').textContent = fmtBytes(chain.sizeOnDisk);
  $('disk-note').textContent = chain.pruned ? 'Pruned' : 'Full chain';
  $('uptime').textContent = fmtDuration(node.uptime);
  $('traffic').textContent = `↑ ${fmtBytes(node.bytesSent)} · ↓ ${fmtBytes(node.bytesRecv)}`;

  $('hashrate').textContent = fmtHash(mining.hashrate);
  $('difficulty').textContent = fmtDifficulty(mining.difficulty);

  const warnings = $('warnings');
  warnings.replaceChildren(...s.warnings.map((w) => {
    const div = document.createElement('div');
    div.className = 'card warning small';
    div.textContent = w;
    return div;
  }));

  const rows = s.peers
    .slice()
    .sort((a, b) => Number(a.inbound) - Number(b.inbound) || a.since - b.since)
    .map((p) => row([
      [p.addr, 'mono'],
      [p.network],
      [p.inbound ? 'Inbound' : 'Outbound'],
      [(p.version || '').replace(/^\/|\/$/g, '')],
      [p.height >= 0 ? fmtInt(p.height) : '–', 'num mono'],
      [p.ping == null ? '–' : `${Math.round(p.ping * 1000)} ms`, 'num'],
      [fmtDuration(Date.now() / 1000 - p.since), 'num'],
    ]));
  if (rows.length) $('peer-rows').replaceChildren(...rows);
  else placeholder($('peer-rows'), 7, 'No peers yet.');

  localAddresses = node.localAddresses;
  renderP2p();
}

function renderBlocks(blocks) {
  $('blocks').replaceChildren(...blocks.map((b) => {
    const li = document.createElement('li');
    const h = document.createElement('span');
    h.className = 'h mono';
    h.textContent = fmtInt(b.height);
    const hash = document.createElement('span');
    hash.className = 'hash mono small';
    hash.textContent = b.hash;
    hash.title = b.hash;
    const when = document.createElement('span');
    when.className = 'when small';
    when.textContent = `${b.txs == null ? '' : `${fmtInt(b.txs)} tx · `}${fmtAgo(b.time)}`;
    li.append(h, hash, when);
    return li;
  }));
}

// The indexes EvrLight reads. "Unknown" is a real answer: the node said something that does
// not clearly mean the index is off, and guessing either way would be worse than saying so.
const INDEX_STATE_WORDS = {
  available: 'Available',
  missing: 'Missing',
  untested: 'Untested',
  unknown: 'Unreadable',
};

function renderIndexes(data) {
  const list = data && Array.isArray(data.indexes) ? data.indexes : [];
  if (!list.length) return;
  $('indexes').replaceChildren(...list.map((ix) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = ix.name;
    const state = document.createElement('span');
    state.className = `state state-${ix.state}`;
    state.textContent = INDEX_STATE_WORDS[ix.state] || ix.state;
    if (ix.message) state.title = ix.message;
    li.append(name, state);
    return li;
  }));
  // "Untested" is not a fault and must not be read as one: there was simply nothing on the
  // chain to test that index against yet.
  const bad = list.filter((ix) => ix.state === 'missing' || ix.state === 'unknown');
  const untested = list.filter((ix) => ix.state === 'untested');
  const note = $('index-note');
  note.hidden = bad.length === 0 && untested.length === 0;
  note.textContent = bad.length
    ? 'EvrLight needs all four. Switching one on means reindexing the whole chain, so turn it on before the node has caught up if you can.'
    : untested.length
      ? 'Nothing is wrong: the chain has not given this one anything to test against yet. Hover it for the detail.'
      : '';
}

function renderWallet(w) {
  if (!w || w.state === 'starting' || w.state === 'error') return;
  if (!w.enabled) {
    $('evr-balance').textContent = 'No wallet';
    placeholder($('asset-rows'), 2, 'This node runs without a wallet.');
    return;
  }
  $('evr-balance').textContent = w.evr == null ? (w.evrError || 'unreadable') : `${fmtQuantity(w.evr)} EVR`;
  if (w.assets.length) {
    $('asset-rows').replaceChildren(...w.assets.map((a) => row([[a.name, 'mono'], [fmtQuantity(a.quantity), 'num mono']])));
  } else {
    placeholder($('asset-rows'), 2, 'This wallet holds no assets.');
  }
  const note = $('asset-note');
  note.hidden = !w.truncated;
  note.textContent = w.truncated ? `Showing the first ${w.assets.length} of ${w.total}.` : '';
}

let lastUpdate = 0;
const timeOf = (ms) => new Date(ms).toLocaleTimeString();

async function pollStatus() {
  let current = false;
  try {
    const s = await getJson('api/status');
    current = s.state === 'running';
    if (current) { renderStatus(s); lastUpdate = Date.now(); }
    else if (s.state === 'busy') showBusy(s.message);
    else if (s.state === 'starting') showStarting(s.message);
    else showError(s.message);
  } catch {
    setPill('bad', 'Offline');
    $('sync-note').textContent = 'The dashboard cannot reach its server.';
  }
  // Everything outside the hero was drawn from the last good reading. If that is not this one,
  // it is out of date and must not be shown as though it were live.
  document.body.classList.toggle('stale', !current && lastUpdate > 0);
  // When the figures are stale this is the time they are from, which is the useful thing to
  // know. It is not the time of the last attempt: a failed attempt updates nothing.
  $('updated').textContent = lastUpdate ? `Updated ${timeOf(lastUpdate)}` : 'Not updated yet';
}

async function poll(path, render) {
  try {
    render(await getJson(path));
  } catch { /* the status poll reports the outage */ }
}

const pollBlocks = () => poll('api/blocks', (b) => { if (Array.isArray(b)) renderBlocks(b); });
const pollIndexes = () => poll('api/indexes', renderIndexes);
const pollWallet = () => poll('api/wallet', renderWallet);

// Connect tab
let connect = null;
let localAddresses = [];
function renderP2p() {
  if (!connect) return;
  const host = localAddresses.length ? localAddresses[0].replace(/:\d+$/, '') : location.hostname;
  $('p2p-addr').textContent = `${host.includes(':') ? `[${host}]` : host}:${connect.p2pPort}`;
}
// Values the page masks on screen. Copy takes the real one, not the dots.
const secrets = {};
const MASK = '•'.repeat(8);
let revealed = false;

async function loadConnect() {
  try {
    connect = await getJson('api/connect');
  } catch { return; }
  $('rpc-host').textContent = connect.rpcHost;
  $('rpc-port').textContent = connect.rpcPort;
  $('rpc-user').textContent = connect.rpcUser;
  secrets['rpc-pass'] = connect.rpcPass || '';
  $('rpc-pass').textContent = revealed ? secrets['rpc-pass'] : MASK;
  renderP2p();
}

$('reveal').addEventListener('click', () => {
  revealed = !revealed;
  $('rpc-pass').textContent = revealed ? (secrets['rpc-pass'] || '') : MASK;
  $('reveal').textContent = revealed ? 'Hide' : 'Show';
});

document.querySelectorAll('.copy[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
  const key = btn.dataset.copy;
  const text = key in secrets ? secrets[key] : $(key).textContent;
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied';
  } catch {
    btn.textContent = 'Copy failed';
  }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
}));

document.querySelectorAll('.tabs button').forEach((btn) => btn.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach((b) => {
    const on = b === btn;
    b.setAttribute('aria-selected', String(on));
    $(`tab-${b.dataset.tab}`).hidden = !on;
  });
}));

pollStatus();
pollBlocks();
pollIndexes();
pollWallet();
loadConnect();
setInterval(pollStatus, STATUS_MS);
setInterval(pollBlocks, BLOCKS_MS);
setInterval(pollIndexes, INDEX_MS);
setInterval(pollWallet, WALLET_MS);
