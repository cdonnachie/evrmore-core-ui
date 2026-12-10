# Evrmore Core dashboard

The page the Evrmore Core Umbrel app opens to. Plain Node.js, no npm packages,
no build step.

`server.js` serves the files in `public/` and a small JSON API. The browser
never talks to the node, and nothing the server calls can spend or sign. A few
calls change something, all from the page's own buttons: `stop`, which the
Settings tab uses to restart the node with new settings, and the wallet's new
address, encryption, unlock and lock (see [The wallet](#the-wallet)).

| Endpoint | Calls |
|---|---|
| `/api/status` | `getblockchaininfo`, `getnetworkinfo`, `getpeerinfo`, `getmempoolinfo`, `getmininginfo`, `uptime`, `getnettotals` |
| `/api/blocks` | `getblockcount`, `getblockhash`, `getblockheader` |
| `/api/indexes` | `getblockchaininfo` (which network to probe with), then `getrawtransaction`, `getaddresstxids`, `listaddressesbyasset` and `getspentinfo` |
| `/api/wallet` | `getbalance`, `listmyassets`, `getwalletinfo`, `listunspent`, `listreceivedbyaddress` |
| `/api/wallet/<action>` (POST) | `address`: `getnewaddress`; `unlock`: `walletpassphrase`; `lock`: `walletlock`; `encrypt`: `encryptwallet`; `passphrase`: `walletpassphrasechange`; `words`: `getmywords`, with `walletpassphrase` and `walletlock` around it on an encrypted wallet; `noted`: none |
| `/api/charts` | `getblockchaininfo`, then `getblockcount`, `getblockhash` and `getblockheader` for the last 7 days of blocks, read once and kept in memory |
| `/api/events` | `waitfornewblock`: one long-poll on the node, passed on to every open page as server-sent events |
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
- Tabs: the latest eight blocks, the peer list, the node's wallet (see
  [The wallet](#the-wallet)), and Connect: the P2P address and the RPC host,
  port, user and password.
- Node warnings, when there are any.
- When the node is too busy to answer, the last figures stay on screen, dimmed,
  with the time they were taken, and a syncing node's block count keeps moving.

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

A syncing node is busy most of the time, though: `evrmore-cli getblockchaininfo`
has been timed at 26 seconds on one. So while the last reading said the node was
syncing, a busy answer reads **Synchronising** and *Verifying blocks*, not
**Busy**, and the block count keeps moving. It comes from `waitfornewblock`,
which reads its own lock rather than `cs_main` and answers at once. The block
watcher calls it every second, the server keeps the height it last gave, and a
busy answer carries it. While syncing, a block event moves that count and
nothing more: a full reading per event would compete with the sync for
`cs_main`. The Wallet tab is read only while it is shown, for the same reason.

The server also keeps its last full reading. Once it has one, `/api/status`
waits three seconds for a new one and then answers busy with the old one, so a
page opened during a sync draws the last figures, dimmed, instead of showing
"Connecting" for fifteen seconds and then "Starting". The slow round carries on
and replaces it when it lands. The home-screen widgets use the same reading, with
the live height, rather than showing "Error" while the node is busy.

The node image runs 16 RPC threads instead of 4, so the dashboard, EvrLight
and `evrmore-cli` do not also queue behind each other's waiting calls.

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

## The wallet

The node's wallet holds an EvrLight seller's EVR and assets, so the Wallet tab
gives the user what they need to look after it, with nothing that can spend:

- **Balance, assets and addresses.** The addresses are those handed out by
  `getnewaddress`, held or not, and change addresses while they hold something,
  each with the EVR it holds now from `listunspent`. What an address has
  received is not shown: `listreceivedbyaddress` leaves out mined coins.
- **New address**, with its QR code. `public/qr.js` draws the code in the page
  (byte mode, level M), since the page loads nothing from outside. Each press
  gives a fresh address, never on page load.
- **Encryption.** Encrypt once with a passphrase (the node stops; the image
  starts it again, locked), unlock for 10 minutes, an hour, a day or until the
  node restarts, lock, and change the passphrase. There is no RPC to take
  encryption off. An EvrLight seller signs with this wallet, so a locked one
  stops its sales until it is unlocked here.
- **The 12 words.** A wallet made by this node has 12 words by default
  (`-bip44=1`), and `getmywords` returns them. They do not change when the
  wallet is encrypted, so writing them down once covers every address. The page
  asks until the user says they are written down (`$SETTINGS_DIR/wallet-words-noted`).
  An encrypted wallet shows them only for its passphrase. Checking it means
  `walletpassphrase`: an unlocked wallet is given back the time it had left, and
  a locked one is locked again straight after. The words are hidden after two
  minutes, when the tab is left, or when the browser tab is hidden. An older
  wallet without words is recognised the first time they are asked for, and
  the reminder then stops; encrypting such a wallet gives it a new seed, which
  only the wallet file holds, and the page says to back that up.

Each change needs a JSON request from the page's own origin and, with
`TRUSTED_PROXY` set, a connection from the proxy with the Umbrel login, the same
as Settings. Other containers on the Umbrel's network cannot use them through
this server, though anything with the RPC password can call the node directly.
Only one wallet change runs at a time, a wrong passphrase costs a second, and a
passphrase is passed to the node and dropped: never logged, stored or returned.

## Why some fields are derived

Evrmore Core descends from a Bitcoin Core around 0.16. `connections_in` and
`connections_out`, a peer's `connection_type` and `network`, and
`initialblockdownload` all arrived in later releases. Rather than show blanks,
the inbound and outbound counts are taken from `getpeerinfo`, a peer's network
is derived from its address, and synchronisation falls back to comparing block
height with header height.

## What has been checked

Run `node --test`. Three tests cover the wallet's encryption state, its address list and
the QR code's fixed patterns. Ten more cover the judgement calls: one per index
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

The wallet was checked against the `evrmore-core` image on regtest, through the API:
a new address, words on an unencrypted wallet, encryption (the node restarted and came
back locked), a new address while locked, a wrong passphrase, the words on a locked
wallet (locked again afterwards) and on an unlocked one (its time left unchanged), an
unlock until restart, lock, a passphrase change, and refusals for another origin, a form
post and an unknown action. No passphrase reached the server's log. The tab was looked
at in a browser, locked and unlocked, with the words shown, and at phone width. The QR
encoder matches the `qrcode` package module for module at every mask, versions 1 to 9,
and every code decodes with `jsQR` (`tools/qr-check.js`, run where both are installed).
Not checked: a wallet without 12 words, and the busy-sync display against a real
syncing node; that was checked against a stand-in node whose calls take 20 seconds.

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
