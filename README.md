# Evrmore Core dashboard

The page the Evrmore Core Umbrel app opens to. Plain Node.js, no npm packages,
no build step.

`server.js` serves the files in `public/` and a small JSON API. The browser
never talks to the node: the server makes only read-only RPC calls, none of
which can spend, sign or create anything. The one exception is `stop`, which
the Settings tab uses to restart the node with new settings.

| Endpoint | Calls |
|---|---|
| `/api/status` | `getblockchaininfo`, `getnetworkinfo`, `getpeerinfo`, `getmempoolinfo`, `getmininginfo`, `uptime`, `getnettotals` |
| `/api/blocks` | `getblockcount`, `getblockhash`, `getblockheader` |
| `/api/indexes` | `getblockchaininfo` (which network to probe with), then `getrawtransaction`, `getaddresstxids`, `listaddressesbyasset` and `getspentinfo` |
| `/api/wallet` | `getbalance`, `listmyassets` |
| `/api/charts` | `getblockchaininfo`, then `getblockcount`, `getblockhash` and `getblockheader` for the last 7 days of blocks, read once and kept in memory |
| `/api/events` | `getbestblockhash` and `waitfornewblock`: one long-poll on the node, passed on to every open page as server-sent events |
| `/api/settings` | none to read; saving writes `settings.conf` and calls `stop` |
| `/api/connect` | none; the P2P and RPC addresses from the environment |
| `/api/widget/*` | the umbrelOS home-screen widgets, from the cached status |

Each round is cached briefly and shared between open tabs.

## What it shows

- A slowly turning globe, which can be dragged, with a line from the node to each peer. Each
  address is placed at the nearest city DB-IP knows, rounded to a quarter of a degree, by
  `geo.js` from a table shipped in the image, so no address is sent anywhere. The node's own
  spot comes from the address its peers report seeing it at. Peers on Tor or a private
  network are not drawn. The map code and data come from the
  [Avian Core dashboard](https://github.com/AvianNetwork/avian-core-ui).
- Live updates: a new block reaches the page the moment the node accepts it.
- **Charts**: network hashrate, difficulty and blocks found against the one-minute target, over
  24 hours or 7 days. There is no transaction chart, because `getblockheader` on this
  version of Evrmore has no `nTx`.
- **Settings**: incoming connections, maximum connections, blocks only, the daily upload limit,
  the database cache and the mempool size (see below).
- Synchronisation: percentage, block height against headers, a progress bar.
  While the node starts, the start-up message RPC returns drives the bar.
- Peers in and out, mempool, blockchain size, uptime and traffic.
- Network hashrate and difficulty.
- **Indexes**: whether `txindex`, `addressindex`, `spentindex` and
  `assetindex` are available. EvrLight needs all four, and a node without one
  is the single most common reason a seller cannot start.
- Tabs: the latest eight blocks, the peer list, the node's wallet (EVR balance
  and the assets it holds), and Connect: the P2P address and the RPC host,
  port, user and password.
- Node warnings, when there are any.
- When the node is too busy to answer, the last figures stay on screen, dimmed,
  with the time they were taken.

Umbrel's login is in front of the app, so the dashboard has none of its own.
The page sends a strict Content-Security-Policy, loads nothing from outside
(Inter and the logomark are bundled), and serves only the files in `public/`.

## The RPC password on the Connect tab

It is shown, masked until the Show button is pressed, because an EvrLight
seller configured by hand needs it and Umbrel's own Bitcoin app shows its
credentials for the same reason. Two things that depends on:

- **The app's _Require Umbrel login_ setting is the boundary.** With it off,
  anything on the home network can open this page and read the password, and
  that password can use the node's wallet. The page says so next to it.
- **Other apps on the same Umbrel can read it regardless.** Containers on the
  Umbrel's Docker network reach this server directly, bypassing the proxy that
  enforces the login. That is true of any app's credentials there, but it is
  worth knowing rather than assuming the login protects everything.

Nothing else is masked, and no key, seed or private key is read anywhere in
the server.

## Reading the index states

There is no `getindexinfo` on a node this old, so each index has to be probed.
All four refuse differently, and two of them cannot simply be asked, so there
is one reader per index rather than one rule for all four.

| Index | Probe | How it refuses |
|---|---|---|
| `txindex` | `getrawtransaction` on a made-up txid | The message names `-txindex`. With the index on it just says "No such mempool or blockchain transaction", so the two are told apart by that switch name — and since both begin "No such", the order they are checked in matters. |
| `addressindex` | `getaddresstxids` on an address with no history | Throws **"No information available for address"**. The sentence "address index not enabled" is written to debug.log by `error()` inside `GetAddressIndex` and never reaches the caller, so matching on it would read every switched-off node as unreadable. An empty list means it is on. The address is one whose hash160 is all zeros, so its key cannot exist and it can have no history — but the version byte is part of the address, so the one to ask with depends on the chain, or the node rejects it as "Invalid address". |
| `spentindex` | `getspentinfo` on an outpoint a later block **is known to spend** | Throws "Unable to get spent info" — but so does a working index asked about an outpoint it has never seen. The two are only distinguishable if the outpoint is certainly spent, so the probe first walks back through recent blocks for a transaction input to ask about. A quiet chain can run a long way with nothing but coinbase transactions, so it looks back 2,000 blocks, fetched a hundred at a time. |
| `assetindex` | `listaddressesbyasset` | Does not throw at all. It **returns a sentence** saying the call is not functional without `-assetindex`, as a successful result, before it even checks its arguments. `getassetdata` is no use here: it answers out of the asset cache whether or not the index is set. Before assets are active at the current height it throws its own usage text, which is not an answer about the index. |

Four states, because a probe can fail to decide for two quite different reasons:

| State | What it means |
|---|---|
| Available | The index answered. |
| Missing | The node said so, in one of the three ways above. |
| Untested | There was nothing on the chain to test against — `spentindex` on a chain where nothing has been spent in the last 2,000 blocks, or `assetindex` before assets are active at this height. Nothing is wrong, and the page does not colour it as though something were. |
| Unreadable | The probe got an answer it could not interpret. The node's own words are kept in the tooltip. |

Switching an index on later means reindexing the whole chain, which the page
says when any of the four is not available.

### A node that is busy, and one that is stale

A node verifying blocks holds `cs_main` for long stretches and does not answer
while it does. With a fifteen-second limit on each call that shows up as a
request that never returns, which is not the same thing as a node that is not
there. `classifyFetchError` tells the two apart — `AbortSignal.timeout` rejects
with a `TimeoutError`, which undici either hands over directly or wraps as the
cause of its own error — and the endpoint answers `busy` rather than
`starting`.

That distinction matters because of what is already on the page. Every figure
outside the hero was drawn from the last reading that worked, and when the
current one did not, those figures are old. The page says so: the pill reads
**Busy**, the note names the time the figures are from, and everything but the
hero is dimmed. The footer's "Updated" time is the time of the last reading
that *worked*, not of the last attempt, because a failed attempt changed
nothing on screen.

Before this, a mainnet node part-way through its first sync showed "Starting —
The node is not answering yet" above four peers, a peer list and an uptime,
all of them minutes old and none of them marked as such.

### A node that is still starting

Evrmore's warmup check sits in `CRPCTable::execute`, which runs once per call.
In a batch that means every entry comes back with its own `-28` while the
batch itself succeeds, so a probe cannot assume a failed call is an answer
about what it asked. `/api/indexes` raises the first `-28` it sees and the
endpoint reports `starting`, which the page already knows how to show.

That matters more than it sounds, because a reading is cached. A verdict that
decided something is kept for five minutes — an index cannot be switched on
without a restart and a reindex — but one containing an *unreadable* is kept
for fifteen seconds. Otherwise a single bad moment is what the page shows for
the next five minutes, which is exactly what happened to all four indexes at
once on a node that had just restarted. `untested` is kept for the full five
minutes: it is not a fault, and re-walking 2,000 blocks every fifteen seconds
to find nothing again costs far more than the answer is worth.

## Settings

Saving writes `$SETTINGS_DIR/settings.conf` and stops the node over RPC. The
[node image](https://github.com/cdonnachie/evrmore-core-docker) reads that file at each
start, before its own lines and `user.conf` (this node keeps the first value it reads for a
setting), and starts `evrmored` again after a stop over RPC. The four indexes are not
settings: EvrLight needs all of them, so the image keeps them on.

Changing settings needs a JSON request from the page's own origin and, with `TRUSTED_PROXY`
set, a connection from that proxy. umbrelOS 1.x runs the proxy with the login on the host,
so its requests arrive from the Docker network's gateway (`gateway`); older versions ran it
as the app's `app_proxy` container. Started as root, the server gives `SETTINGS_DIR` to
`RUN_AS` (default `1000:1000`), because an app update has Docker create that folder owned
by root, and then drops to that user.

## Why some fields are derived

Evrmore Core descends from a Bitcoin Core around 0.16. `connections_in` and
`connections_out`, a peer's `connection_type` and `network`, and
`initialblockdownload` all arrived in later releases. Rather than show blanks,
the inbound and outbound counts are taken from `getpeerinfo`, a peer's network
is derived from its address, and synchronisation falls back to comparing block
height with header height.

## What has been checked

Run `node --test`. Ten tests cover the judgement calls: one per index
reader, using Evrmore's own refusal strings; that a warming-up node is raised
rather than read as four broken indexes; that a node too slow to answer is not
called absent; that an undecided reading is not kept while a decided one is;
that a cache round is shared and a failed one never kept; deriving a peer's
network; and the widget number formatting.

Two of those tests exist because they caught something. The `addressindex`
reader was matching a string the RPC does not send, and the rewritten cache
handed out a failed round for ever.

Checked by running the server with no node behind it: the page, fonts and
logomark are served with the Content-Security-Policy and `nosniff` headers; a
path outside `public/` answers 404; every API endpoint reports `starting`
rather than failing when the node is unreachable; and the sync widget renders
in that state.

The index readers are written against Evrmore Core's own source rather than
guessed at: `src/rpc/rawtransaction.cpp` for `txindex`, `src/rpc/misc.cpp` for
`addressindex` and `getspentinfo`, and `src/rpc/assets.cpp` for the
`-assetindex` guard in `listaddressesbyasset`.

**Not checked:** the page has been seen running against real syncing and
synchronised nodes on both networks, but the *missing* branch of each probe
has not: no node with an index switched off has been tried, so those readers
rest on the source rather than on having seen them. Nor has the mainnet probe
address been put to a mainnet node yet, the wallet tab been seen with assets
in it, the peer list with many peers, or the page at phone width.

The globe, live updates, Charts and Settings were checked on regtest against Evrmore
2.0.0test1: a block reached an open page as an event; a save restarted the node with the
new values, including with incoming connections off (the node image leaves out `bind=` then,
as the node refuses to start with both); and both tabs render. Not yet seen on a synced
node with real peers.

## Map data

`geo/ip-place.bin.gz` and `public/globe-land.json` are built by `tools/build-geo.js` from
[DB-IP IP to City Lite](https://db-ip.com/db/download/ip-to-city-lite) under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), credited on the page as the
licence requires, and [Natural Earth](https://www.naturalearthdata.com) land, public domain.
The current table is from December 2026; see the
[Avian Core dashboard](https://github.com/AvianNetwork/avian-core-ui) for how to refresh it.

## The logomark

`logomark.svg` is Evrmore's own, taken from the
[branding kit](https://github.com/EvrmoreOrg/Evrmore-Branding-Kit)
(`Evrmore_Logos/SVG/evr_logo_512.svg`), used unchanged. The page's accent
colours are that logo's gradient, `#6ADDFF` to `#06C6FF`.

That repository carries no licence file, so the terms are whatever Evrmore
intends by publishing a kit of "logos and other materials for marketing". For
an app that represents Evrmore that is almost certainly the point, but it is
worth a word with the project before this goes anywhere official.
