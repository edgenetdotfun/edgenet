# Record formats

Every record Edgenet writes is UTF-8 text in a single Memo v1 instruction
(`Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo`). Lines are separated by `\n`, field order is fixed, and the memo text is
exactly what is signed. The source of truth for each format is named below.

## Edgenet transactions

Records on Edgenet are version-2 transactions (SIMD-0385) signed with ML-DSA-44 (SIMD-0759):

```
0x82 | header(3) | config mask u32 LE | blockhash(32) | nIx u8 | nAddr u8 | addresses(32·n)
     | config values (4 B per set mask bit) | instruction headers (program u8, nAcc u8, nData u16 LE)
     | instruction payloads | typed signatures
```

A typed ML-DSA-44 signature is `0x01 | bump | public key (1312 B) | signature (2420 B)`, signed over the message
(everything before the signatures) with the signer's 32-byte address as the ML-DSA context. The signer's address is
derived from its public key:

```
address = sha256("typed-signer" | scheme | sha256(public key) | bump | system program | "ProgramDerivedAddress")
```

with the highest `bump` that gives an off-curve point. Keys come from a 32-byte seed:
`xi = sha256("solana-ml-dsa-44-key-derive-v1" | seed)`. Source: [lib/edge.js](../lib/edge.js).

A transaction is at most 8,192 bytes, which leaves 4,340 bytes of memo for a single signer.

## Painting

```
EDGE #<seq> $<SYMBOL> <mint>
<row 1>
…
<row 25>
```

Each row is 36 square emoji from a fixed palette: ⬛ ⬜ 🟥 🟧 🟨 🟩 🟦 🟪 🟫. Each pixel takes the nearest palette
colour in CIELAB. The grid is 36 × 25 because an explorer draws an emoji 0.7 times as wide as its line is tall, so a
square logo comes out square.

An animated logo adds one transaction per frame, at most 8:

```
EDGE #<seq> $<SYMBOL> <mint> frame <i>/<n>
<rows>
```

Source: [lib/paint.js](../lib/paint.js).

## Certificate

```
EDGENET CERTIFICATE v1
token: $<SYMBOL> <name>
mint: <mint>
launcher: <wallet>
launch tx: <mainnet signature>
launched: <ISO 8601, seconds>
supply: <raw supply>
metadata: <metadata URI>
metadata sha256: <hex>
painted: Edgenet block <slot>, tx <signature>
```

## Deployer message

```
EDGENET MESSAGE v1
token: $<SYMBOL> <mint>
deployer: <wallet>
deployer signature: <base58 ed25519 signature>      ← present only when the wallet signed

<text, up to 1,000 characters>
```

The statement the wallet signs is the memo **without** the `deployer signature:` line. To verify, remove that line,
then check the ed25519 signature against the `deployer:` address. Because the mint is inside the statement, a
signature cannot be moved to another token. Source: [lib/records.js](../lib/records.js).

## Holder backup

```
EDGENET HOLDERS v1
token: $<SYMBOL>
mint: <mint>
solana slot: <slot>
holders: <count>
held: <raw amount held by all holders>
root: <hex Merkle root>
list: <URL of the full list>
```

The list is sorted by amount (high to low), then by owner. Each leaf is `sha256(owner (32 B) | amount (u64 LE))`.
Levels are hashed in pairs from left to right, `sha256(left | right)`; an odd last node moves up unchanged. An empty
list has a root of 64 zeros.

## Logo shards and manifest

The original logo file is split into `k` data shards of 3,000 bytes (the last one zero-padded) plus `m` parity shards
(`m = max(2, ceil(k / 4))`). The code is a systematic Reed-Solomon code over GF(2^8) (polynomial `0x11d`) with a
Cauchy parity matrix, so any `k` of the `k + m` shards rebuild the file. Source: [lib/rs.js](../lib/rs.js).

```
EDGENET LOGO v1
mint: <mint>
file: <sha256> <bytes> <mime>
shard: <index>/<total> k=<k> size=<shard size>
<shard bytes, base64>
```

```
EDGENET LOGO MANIFEST v1
token: $<SYMBOL>
mint: <mint>
file: <sha256> <bytes> <mime>
uploaded logo sha256: <sha256 of the file as uploaded>
coding: reed-solomon gf256, k=<k>, m=<m>, shard <size> B, any <k> of <k+m> rebuild it
shards: <signature> <signature> …
```

## Transparency log

Leaves and nodes follow RFC 9162: `leaf = sha256(0x00 | message)`, `node = sha256(0x01 | left | right)`, where
`message` is the signed message bytes of an Edgenet transaction the painter wrote. Source: [lib/log.js](../lib/log.js).

Checkpoint, on Edgenet, signed by the painter:

```
EDGENET LOG v1
size: <leaves>
root: <hex>
previous: size <n>, root <hex>, tx <signature>      (or: none)
solana mainnet: slot <slot>, blockhash <blockhash>
time: <ISO 8601, seconds>
log: <URL of the log page>
```

The mainnet slot and blockhash prove the checkpoint could not have been made before that slot.

Anchor, on Solana **mainnet**:

```
EDGENET ANCHOR v1 size <leaves> root <hex> edgenet tx <checkpoint signature>
```

The API serves the leaves, inclusion proofs and consistency proofs: `GET /api/log`, `/api/log/leaves`,
`/api/log/proof`, `/api/log/consistency`.

## Quantum ID

```
EDGENET ID v1
wallet: <Solana wallet>
edgenet key: <ML-DSA-44 signer address>
issued: <timestamp>
```

The wallet signs this statement with ed25519, the user's ML-DSA-44 key signs the Edgenet transaction that carries it,
and the painter co-signs as fee payer. Guestbook entries (`EDGENET GUESTBOOK v1`) and canvas pixels
(`EDGENET CANVAS v1`) are signed the same way. Source: [api/social.mjs](../api/social.mjs).
