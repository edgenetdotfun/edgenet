# Security

## Reporting a vulnerability

Please report it privately by direct message to [@edgenetdotfun](https://x.com/edgenetdotfun), not in a public issue.
Include what you found, how to reproduce it, and what it affects. We reply as soon as we can and credit reporters who
want credit.

## What the code guarantees

- **Wallets sign only what the user asked for.** Before a wallet is asked to sign a launch or a claim, the browser
  decodes the transaction and refuses it unless it contains only the instructions that action needs, with your wallet as
  the only payer and SOL spent no higher than the dev buy you entered ([lib/txcheck.js](lib/txcheck.js), tested in
  [test/txcheck.test.mjs](test/txcheck.test.mjs)). The server then relays only a transaction whose message hash it
  prepared.
- **No custody.** The server never holds user funds or user keys.
- **Records are checkable without this server.** Every record carries an ML-DSA-44 signature that verifies offline, the
  transparency log's roots are anchored on Solana mainnet, and the raw signed transactions are archived
  (`GET /api/log/archive`).

## Abuse limits

- Every POST route is rate-limited per IP before its body is read; bodies are capped at 64 KB (8 MB only where a logo
  is uploaded).
- One IP can prepare launches for at most three different wallets an hour, and a vanity address that is not launched
  goes back to the pool after its 15-minute reservation, so unlaunched requests cannot drain it.
- A new prepare for a wallet never cancels one that wallet is still signing.
- Text written to Edgenet (deployer messages, guestbooks, announcements) cannot contain links.
- Pages are served with a strict Content-Security-Policy and `frame-ancestors 'none'`.

## Dependencies

`npm audit` reports no known vulnerabilities. Three transitive packages are pinned to patched releases with npm
`overrides` in [package.json](package.json): `toml` (loaded by Anchor), and `uuid` and `stream-json` (used by the
RPC client inside `@solana/web3.js`). CI installs from the lockfile and runs the tests on every push.
