<p align="center">
  <img src="web/public/og.png" alt="Edgenet" width="100%">
</p>

<h1 align="center">Edgenet</h1>

<p align="center">
  <b>A pump.fun launchpad where every token gets its own block on Solana's post-quantum network.</b>
</p>

<p align="center">
  <a href="https://edgenet.fun">Website</a> ·
  <a href="https://edgenet.fun/log">Transparency log</a> ·
  <a href="https://edgenet.fun/stats">Live stats</a> ·
  <a href="https://edgenet.fun/docs">Docs</a> ·
  <a href="https://x.com/edgenetdotfun">X</a>
</p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.13-3c873a">
  <img alt="Solana" src="https://img.shields.io/badge/solana-mainnet%20%2B%20edgenet-9945ff">
  <img alt="Signatures" src="https://img.shields.io/badge/signatures-ML--DSA--44-14f195">
</p>

---

Edgenet launches tokens on [pump.fun](https://pump.fun) and paints each token's logo into a transaction on
**Solana Edgenet**, Solana's post-quantum test cluster, where transactions are signed with **ML-DSA-44**
(FIPS 204) instead of ed25519. Every record the site writes there joins an append-only Merkle log whose checkpoints are
signed on Edgenet and anchored on Solana mainnet every hour.

Anyone can check all of it from the chains alone, in the browser, without trusting this server.

## Contents

- [How it works](#how-it-works)
- [What gets written to Edgenet](#what-gets-written-to-edgenet)
- [Verify it yourself](#verify-it-yourself)
- [Features](#features)
- [Project layout](#project-layout)
- [Running locally](#running-locally)
- [Tests](#tests)
- [Deploying](#deploying)
- [Security model](#security-model)
- [Durability](#durability)
- [Official token](#official-token)

## How it works

```
  your wallet                      Edgenet server                         chains
  ───────────                      ──────────────                         ──────
  fill in the form  ──────────▶  pin metadata on IPFS
                                 build the pump.fun create_v2 tx
                                 (vanity mint ending in `edge`)
  sign it once      ◀──────────  simulate, return it unsigned
                    ──────────▶  check it is the tx it built       ──▶  Solana mainnet
                                                                         (token live on pump.fun)
                                 logo → 36 × 25 emoji grid
                                 sign with ML-DSA-44               ──▶  Solana Edgenet
                                                                         (the token's block)
                                 certificate, holder backups,
                                 message, logo shards              ──▶  Solana Edgenet
                                 every record → Merkle log
                                 hourly checkpoint (ML-DSA-44)     ──▶  Solana Edgenet
                                 anchor of that checkpoint         ──▶  Solana mainnet
```

1. **Launch.** The launcher's wallet signs exactly one transaction: pump.fun's `create_v2`, with an optional dev buy in
   the same transaction. The server builds and simulates it, binds it by message hash, and refuses to relay anything
   else. It never holds a launcher's funds or keys.
2. **Paint.** Once the token is live, its logo is reduced to a grid of coloured square emoji (nearest colour in
   CIELAB) and written as a memo on Edgenet, signed by the painter's ML-DSA-44 key. Animated GIF and WebP logos are
   painted frame by frame (up to 8 frames).
3. **Record.** Further records follow: a certificate tying the mainnet launch to its Edgenet block, hourly holder
   backups with a Merkle root, the deployer's optional message, and the original logo file itself, split into
   Reed-Solomon shards so any *k* of *k + m* shards rebuild it.
4. **Log.** Every transaction the painter writes becomes a leaf in one append-only Merkle tree
   ([RFC 9162](https://www.rfc-editor.org/rfc/rfc9162) hashing). Each hour the painter signs a checkpoint of the tree
   on Edgenet, naming the checkpoint before it, and a short anchor of that checkpoint is written to Solana mainnet.

## What gets written to Edgenet

Every record is plain UTF-8 in a [Memo](https://spl.solana.com/memo) instruction, so any explorer shows it as text.
Field order is fixed, because the text is exactly what gets signed.

| Record | First line | Written |
| --- | --- | --- |
| Painting | `EDGE #<seq> $<SYMBOL> <mint>` then the emoji grid | once per token, after launch |
| Animation frame | `EDGE #<seq> $<SYMBOL> <mint> frame i/n` | per frame of an animated logo |
| Certificate | `EDGENET CERTIFICATE v1` | once, after the painting |
| Deployer message | `EDGENET MESSAGE v1` | once, if the launcher wrote one |
| Holder backup | `EDGENET HOLDERS v1` | hourly per token, with a Merkle root of every holder |
| Logo shard | `EDGENET LOGO v1` | the original logo, Reed-Solomon coded |
| Logo manifest | `EDGENET LOGO MANIFEST v1` | lists the shard transactions |
| Log checkpoint | `EDGENET LOG v1` | hourly |
| Mainnet anchor | `EDGENET ANCHOR v1` | hourly, on Solana **mainnet** |
| Quantum ID | `EDGENET ID v1` | when a user links their own ML-DSA-44 key |

Exact formats: [docs/RECORDS.md](docs/RECORDS.md).

## Verify it yourself

Each token page has a **Verify** button per record. They run in the browser, fetch the raw transactions from Edgenet,
and check:

- the ML-DSA-44 signature over the exact transaction bytes, and that the signer's address derives from its public key;
- that the memo says what the page shows (token, mint, text, grid);
- for a deployer message, the launcher wallet's own ed25519 signature over the statement;
- that the transaction is a leaf of the transparency log, with an inclusion proof against a signed checkpoint.

The **logo rebuild** fetches the shards from Edgenet, decodes the Reed-Solomon code, and checks the file's SHA-256
against the manifest.

The [transparency log page](https://edgenet.fun/log) audits the whole log: it downloads every leaf, recomputes the root
at each checkpoint, checks each checkpoint's signature and its link to the one before, verifies the consistency proofs,
reads the mainnet anchors back from Solana mainnet, and spot-checks random leaves against Edgenet.

## Features

- **Pairs.** Launch against SOL, the official token, USDC, or any quote token on pump.fun's custom-pair list. A paired
  dev buy routes SOL into the quote token and into the new token inside the same transaction.
- **Creator rewards.** The launcher picks who earns pump.fun's creator fee: the token's **holders** (pump.fun's holder
  rewards) or the **deployer**.
- **My tokens.** A launcher sees their tokens and claims waiting creator fees from all of them in one transaction,
  built and simulated by the server and signed by the launcher's wallet.
- **Deployer message.** An optional message written to Edgenet right after the painting, optionally signed by the
  launcher's wallet so anyone can prove who wrote it. Links are refused.
- **Vanity mints.** Every token address ends in `edge`, from a pool of keys ground ahead of time
  ([tools/grind](tools/grind)). A key is issued once and never to a second wallet.
- **Quantum ID.** A user can make their own ML-DSA-44 key in the browser, link it to their Solana wallet (both keys
  sign the link), and sign guestbook entries and token canvases with it. The key never leaves the browser.
- **Gallery and explorer.** Every painting, newest first; tokens on the curve and graduated to PumpSwap, with market caps
  across graduation.

## Project layout

```
api/            Node server: HTTP API, static site, background workers
  server.mjs      routes and rate limits
  launch.mjs      validate → prepare (build + simulate create_v2) → submit (relay only what was prepared)
  painter.mjs     paints each new token on Edgenet
  records.mjs     certificates, holder backups, messages, logo shards, manifests
  edgelog.mjs     the transparency log: leaves, checkpoints, proofs, mainnet anchors
  rewards.mjs     creator-fee claims for My tokens
  pairs.mjs       quote-token list and pair lookup tables
  vanity.mjs      pool of `…edge` mint keys
  official.mjs    watches for the official token going live
  social.mjs      Quantum ID, guestbooks, canvases
  stats.mjs       live Edgenet network numbers (cached) and what the site has written
  ip.mjs          the client key rate limits use (IPv4 address, IPv6 /64)
  db.mjs          SQLite (node:sqlite) schema and migrations
lib/            Shared by the server and the browser
  edge.js         Edgenet v2 transactions: ML-DSA-44 signing and verification (SIMD-0759 / SIMD-0385)
  txcheck.js      checks a prepared launch or claim in the browser before the wallet signs it
  log.js          RFC 9162 Merkle tree, inclusion and consistency proofs, checkpoint and anchor texts
  records.js      certificate, holder and message formats
  paint.js        logo → emoji grid (CIELAB nearest colour), animation frames
  rs.js           Reed-Solomon erasure code over GF(2^8)
  pump.mjs        pump.fun program accounts, instructions and pricing
  pair.mjs        quote tokens: reserves, first-buy routing
web/            Front end (vanilla JS, bundled with esbuild)
  src/main.js     pages and client-side verification
  src/pq.js       browser verification of Edgenet records
  src/qid.js      Quantum ID key handling in the browser
  src/wallet.js   Wallet Standard connection
scripts/        Operator tools: build, launch gate, lookup tables, mainnet simulations
e2e/            End-to-end tests against a local validator with pump.fun cloned from mainnet
test/           Unit tests (node:test)
tools/grind/    Rust grinder for vanity mint keys
deploy/         Example systemd unit and Caddy config
```

## Running locally

Requirements: **Node.js 22.13 or newer** (for `node:sqlite`). Rust is needed only to build the vanity grinder.

```bash
git clone https://github.com/edgenetdotfun/edgenet.git
cd edgenet
npm ci
cp .env.example .env        # set SOLANA_RPC to a keyed mainnet RPC; PINATA_JWT for real launches
npm run build               # bundles web/src into web/dist
npm run dev                 # http://127.0.0.1:5610
```

On first start the server creates the database and a painter key (`keys/painter.seed`). The painter funds itself from
the free Edgenet faucet.

To run only the site without writing to Edgenet, switch the background workers off:

```bash
PAINTER=0 RECORDS=0 LOG=0 ANCHOR=0 VANITY_GRIND=0 npm run dev
```

Build the vanity grinder (optional; without it the server only uses keys dropped into `VANITY_DIR`):

```bash
cd tools/grind && cargo build --release
./target/release/edgenet-grind edge 4    # four keys ending in `edge`
```

Every setting is listed with its default in [.env.example](.env.example).

## Tests

```bash
npm test
```

Unit tests cover:

- the transaction check: real launch and claim transactions the server built pass, and tampered copies (an added token
  transfer, SOL sent to someone else, a dev buy into another account or with no minimum, extra token accounts, another
  program, a bigger dev buy, another payer or rewards choice) are refused;
- the Merkle log: inclusion and consistency proofs, and a rewritten history failing;
- the Reed-Solomon code: every *k*-subset of shards rebuilds the file;
- ML-DSA-44 transaction signing and verification;
- launch form validation, the link filter, and pump.fun curve pricing;
- launch state: a re-prepared launch keeps the one being signed, unused and blocked addresses, painting retries, and
  per-client grouping of IPv6 addresses;
- the record formats.

[CI](.github/workflows/ci.yml) runs them on Node 22 and 24, builds the site, and builds the grinder.

The end-to-end suites in [e2e/](e2e) run real launches against a local `solana-test-validator` with pump.fun cloned
from mainnet, and paint on the real Edgenet with free test SOL:

```bash
CLONE_RPC_URL=<keyed mainnet RPC> e2e/validator.sh     # terminal 1
node e2e/run.mjs                                        # terminal 2
```

[scripts/check-pairs.mjs](scripts/check-pairs.mjs) and [scripts/check-graduated.mjs](scripts/check-graduated.mjs)
build launch transactions for real pairs and **simulate** them on mainnet; nothing is sent.

## Deploying

Run `npm ci --omit=dev && npm run build` on the server and start `api/server.mjs` under a process manager behind a
TLS proxy. [deploy/](deploy) has an example systemd unit and Caddy config.

Keep secrets out of the repository and out of unit files: `SOLANA_RPC` (with its API key) and `PINATA_JWT` belong in an
environment file readable only by the service. Back up the painter seed: it signs every record, and the transparency
log's checkpoints are only valid under that key.

## Security model

- **Launchers keep their keys.** Every transaction a user signs is built by the server, simulated, and bound by its
  message hash. Submit relays only a transaction the server prepared for that wallet, unchanged.
- **The browser checks before the wallet signs.** [lib/txcheck.js](lib/txcheck.js) decodes the prepared transaction
  and refuses it unless every instruction is one a launch (or a claim) needs: your wallet as the only payer, the token
  name, ticker and rewards choice you entered, SOL spent no higher than your dev buy and only into your own accounts,
  the dev buy landing in your wallet with a minimum amount out, no token transfers or approvals
  from your accounts, and no other programs. A tampered or faulty server response cannot get anything else signed.
- **Claims pay only the claimer.** A creator-fee claim moves fees from pump.fun's vaults to the claiming wallet, which
  is also the fee payer and the only signer.
- **No custody.** The server never holds user funds. Its own keys are the Edgenet painter (free test SOL), the
  lookup-table authority, which also pays the small mainnet anchor fee, and vanity mint keys, each used once in a
  launch the user signs.
- **Everything is checkable.** The site's claims about a token are on Edgenet and mainnet, and the browser verifies
  them directly against the chains.

Abuse limits, dependency notes and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## Durability

Edgenet is a prototype cluster, and its history may not be kept forever. The records do not depend on it:

- every record's ML-DSA-44 signature verifies offline, from the transaction bytes alone;
- the server keeps every signed transaction in the transparency log and serves them in log order at
  `GET /api/log/archive?from=0&limit=50`, so anyone can keep a complete copy;
- the log's roots are anchored on Solana mainnet every hour, so an archived copy can be checked against mainnet:
  recompute the leaves from the archived transactions, rebuild the root at each checkpoint, and compare it with the
  anchor.

`archive/edgenet-archive.json` in this repository is that copy: every Edgenet transaction the site sent (paintings,
records, Quantum ID posts and the log's checkpoints), exactly as signed, with the checkpoints and their mainnet
anchors. Edgenet was reset on 23 December 2026, so the archive spans two clusters: each transaction names the genesis
hash of the one it landed on, and the earlier cluster's transactions exist nowhere else. The live copy is at
`GET /api/archive.json`, and `/tx/<signature>` on the site shows an archived transaction checked in the browser. Check it without Edgenet and without this site:

```
node scripts/verify-archive.mjs archive/edgenet-archive.json --mainnet
```

The file itself is anchored on Solana mainnet: one memo naming its SHA-256, size and contents, so a copy can be shown
to be byte for byte the one published on that date.

| Archive file (sha256) | Transactions | Solana mainnet anchor |
| --- | --- | --- |
| `0d486cef986ec5c96541560aec35bff1b29833ea958b10653dd59355a1290225` | 541 (both clusters) | `3nvtZiA4U15uxnY1Bp6mzRqRpssueuxzn5YnteT7cbGiDjW1y9ad4TicL8c4KUbnCLcv5czfjz47G9x3q5M3gZ94`, slot 485,082,526, 23 Dec 2026 |

```
node scripts/verify-archive.mjs archive/edgenet-archive.json --anchor <signature>
```

When the archive is refreshed, the new file gets its own anchor (`scripts/anchor-archive.mjs`), and the table grows.

When Edgenet does not answer, the site pauses painting and records without using up their tries, resumes by itself
when the same cluster (same genesis hash) is back, and stays paused if a different cluster appears. The browser's
checks then fall back to the archived bytes, so every record still verifies.

## Official token

**$EDGE** · `5RLfuXNGArPGHwcCk1wsBWwdJ8cN6Wf97bRj2va7edge`

Only trust this address. Edgenet will never DM you first or ask for a seed phrase or private key.

## License

[MIT](LICENSE)

---

<p align="center">Built on <a href="https://pump.fun">pump.fun</a> and Solana Edgenet.</p>
