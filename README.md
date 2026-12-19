<h1 align="center">remetra</h1>

<p align="center"><strong>Every building block earns when the product earns.</strong><br>
An opt-in runtime royalty network for code and financial instruments, settled in USDC on Solana.</p>

<p align="center">
  <a href="https://github.com/remetrabuild/remetra/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/remetrabuild/remetra/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"></a>
  <img alt="Node 24+" src="https://img.shields.io/badge/node-%E2%89%A5%2024-339933.svg">
  <img alt="Status: early development" src="https://img.shields.io/badge/status-early%20development-orange.svg">
</p>

---

AI can build an app in minutes. The developers whose code makes that possible are paid nothing.
Remetra lets a maintainer put a price on a package, lets an app meter how much it actually uses that
package in production, and pays the maintainer — and the maintainers *they* depend on — out of a
vault the app funds.

The same applies to on-chain finance. A vault earns fees while the strategies, feeds and models it
is built on earn nothing. On Remetra a **financial instrument** — a program on Solana — is listed
and paid exactly as a package is.

> **Coders:** list your code, get paid when it's used.
> **Builders:** list your financial instrument, we aggregate it, get paid when it's used.

It is opt-in on both sides: a listing earns only if its creator listed it, and an app or product pays
only for listings it chose to declare.

Live at **[remetra.xyz](https://remetra.xyz)** on Solana mainnet.

## How it works

```mermaid
flowchart LR
  subgraph Creator
    R[List a package or an instrument<br/>and its price]
  end
  subgraph App
    M[Declare what you use<br/>and fund a USDC vault]
    U[Meter usage at runtime]
  end
  R --> REG[(Registry)]
  M --> REG
  U -- signed receipts --> S[Epoch settlement]
  REG --> S
  S -- Merkle root of payouts --> SOL[(Solana)]
  SOL -- automatic payout --> P[Creators paid in USDC,<br/>including upstream dependencies]
```

1. **List.** A creator signs a price for a package or an instrument: per 1,000 uses, per hour running, or a share of revenue, plus the share passed upstream to what it is built on.
2. **Meter.** The app counts how much each listing is used and submits signed usage receipts. Only counts leave the app — never arguments, results, or user data.
3. **Settle.** Each epoch, receipts become a list of what every creator is owed. That list is committed to a single Merkle root, published on Solana.
4. **Pay.** Each creator is paid in USDC against that root, automatically.

The formats — signed envelopes, receipts, the royalty split and the payout tree — are specified in
[`docs/protocol.md`](docs/protocol.md); how the parts fit together, including what is and is not
verified, in [`docs/architecture.md`](docs/architecture.md).

## What can be listed

| | Package | Financial instrument |
|---|---|---|
| What it is | Code published on npm, PyPI or crates.io | A program on Solana: a strategy, a vault, a feed |
| Listed by | Its published name | Its program address, with a display name |
| Proof it is yours | Your wallet, named inside the package or its repository | Your wallet is the program's upgrade authority, read from the chain |
| Used by | Apps | Products, vaults and aggregators |

## Status

Remetra is in early development and **has not been audited**. We are opening the codebase in stages,
as each part is cleaned up for release.

| Component | What it does | In this repo |
|---|---|:---:|
| Protocol primitives | Base58, canonical JSON, ed25519 signed envelopes, the payout Merkle tree | ✅ |
| Registry and settlement core | Packages and instruments, apps and manifests, receipts, epoch settlement, royalty splits, automatic payouts | ✅ |
| HTTP API | Signed-write API over the core, with ownership checks, rate limits and health reporting | ✅ |
| Solana settlement | Publishes payout roots, pays creators and tracks deposits in USDC | ✅ |
| Metering SDK | Call counting for JavaScript and WebAssembly ([guide](docs/sdk.md)), on npm as [`@remetra/sdk`](https://www.npmjs.com/package/@remetra/sdk) | ✅ |
| Package lock | Lets a package run only for funded apps, on npm as [`@remetra/gate`](https://www.npmjs.com/package/@remetra/gate) | soon |
| Zero-knowledge receipts | PLONK circuit proving a receipt's total against a private breakdown | soon |
| eBPF agent | Kernel-level call counting for native libraries | soon |

## Getting started

Requires [Node.js](https://nodejs.org) 24 or newer. There are no dependencies to install.

```sh
git clone https://github.com/remetrabuild/remetra.git
cd remetra
npm test
```

```js
const { keypair, signed, verify, leafHash, merkleRoot, merkleProof, merkleVerify } = require('./backend/lib');

// Every write to Remetra is an envelope signed with an ed25519 key (the same keys Solana uses).
const wallet = keypair();
const envelope = signed(wallet, 'component.register', { name: 'my-package', model: 'calls', rate: 400000 });
verify(envelope.pubkey, envelope.payload, envelope.sig);   // true

// An epoch's payouts are committed to one Merkle root; each creator's payout is a leaf with a short proof.
const leaves = [leafHash(1, wallet.pubkey, 8_500_000)];     // epoch 1, $8.50 in micro-dollars
const root = merkleRoot(leaves);
merkleVerify(leaves[0], merkleProof(leaves, 0), root);      // true
```

Fixed vectors in [`test/lib.test.js`](test/lib.test.js) pin the tree, so any other implementation can be checked against it.

## Design principles

- **Opt-in, both ways.** Nothing is metered unless its creator listed it and the app declared it.
- **Counts, not content.** Metering never reads arguments, results, payloads, or user data.
- **Integer money.** Amounts are integer micro-dollars (USDC base units). Rounding never creates or destroys value.
- **Verifiable payouts.** Every epoch's payouts are fixed by a public root before anyone is paid.
- **Honest limits.** What is and is not verified is written down, not implied.

## Contributing

Issues and pull requests are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md). To report a vulnerability, follow [`SECURITY.md`](SECURITY.md) rather than opening a public issue.

## License

[Apache License 2.0](LICENSE)
