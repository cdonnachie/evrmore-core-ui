# Evrmore Core dashboard

The page the Evrmore Core Umbrel app opens to. Plain Node.js, no npm packages,
no build step.

`server.js` serves the files in `public/` and six JSON endpoints. The browser
never talks to the node: the server makes only read-only RPC calls, none of
which can spend, sign or create anything.

| Endpoint | Calls |
|---|---|
| `/api/status` | `getblockchaininfo`, `getnetworkinfo`, `getpeerinfo`, `getmempoolinfo`, `getmininginfo`, `uptime`, `getnettotals` |
| `/api/blocks` | `getblockcount`, `getblockhash`, `getblockheader` |
| `/api/indexes` | `getrawtransaction`, `getaddresstxids`, `getspentinfo`, `getassetdata`, each with an argument that cannot exist |
| `/api/wallet` | `getbalance`, `listmyassets` |
| `/api/connect` | none; the P2P and RPC addresses from the environment |
| `/api/widget/*` | the umbrelOS home-screen widgets, from the cached status |

Each round is cached briefly and shared between open tabs.

## What it shows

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

There is no `getindexinfo` on a node this old, so each index is probed with a
call that asks for something which cannot exist, and the answer is read:

| State | What it means |
|---|---|
| Available | The call answered, or said the thing asked for does not exist. Either way the index replied. |
| Missing | The node said the index is not enabled. |
| Unreadable | Something else came back. The node's own words are kept, in the tooltip, rather than guessed at. |

Switching an index on later means reindexing the whole chain, which the page
says when any of the four is not available.

## Why some fields are derived

Evrmore Core descends from a Bitcoin Core around 0.16. `connections_in` and
`connections_out`, a peer's `connection_type` and `network`, and
`initialblockdownload` all arrived in later releases. Rather than show blanks,
the inbound and outbound counts are taken from `getpeerinfo`, a peer's network
is derived from its address, and synchronisation falls back to comparing block
height with header height.

## What has been checked

Run `node --test`. Five tests cover the judgement calls: reading an index
probe's three outcomes, deriving a peer's network, and the widget number
formatting.

Checked by running the server with no node behind it: the page, fonts and
logomark are served with the Content-Security-Policy and `nosniff` headers; a
path outside `public/` answers 404; every API endpoint reports `starting`
rather than failing when the node is unreachable; and the sync widget renders
in that state.

**Not checked:** anything that needs a real node. No page has been rendered
against live data, the index probes have never been run against an Evrmore
node — so the exact wording this build returns when an index is off is
unconfirmed, which is why "Unreadable" exists as a third state — and neither
the wallet tab nor the peer list has been seen with real content. Nor has the
image been built, or the page viewed at any width.

## The logomark

`logomark.svg` is Evrmore's own, taken from the
[branding kit](https://github.com/EvrmoreOrg/Evrmore-Branding-Kit)
(`Evrmore_Logos/SVG/evr_logo_512.svg`), used unchanged. The page's accent
colours are that logo's gradient, `#6ADDFF` to `#06C6FF`.

That repository carries no licence file, so the terms are whatever Evrmore
intends by publishing a kit of "logos and other materials for marketing". For
an app that represents Evrmore that is almost certainly the point, but it is
worth a word with the project before this goes anywhere official.
