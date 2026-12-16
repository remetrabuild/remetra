# Architecture

Remetra has four moving parts. Each is deliberately small and replaceable.

```mermaid
flowchart TB
  subgraph app["Inside the app owner's infrastructure"]
    SDK[Metering SDK<br/>JavaScript · WebAssembly]
    AGENT[eBPF agent<br/>native libraries]
  end
  subgraph remetra["Remetra"]
    API[HTTP API<br/>signed writes]
    CORE[Core<br/>registry · receipts · settlement]
    DB[(Ledger)]
  end
  subgraph chain["Solana"]
    ROOT[Payout roots]
    USDC[USDC transfers]
  end
  SDK -- usage receipts --> API
  AGENT -- usage receipts --> API
  API --> CORE --> DB
  CORE -- one root per epoch --> ROOT
  CORE -- automatic payouts --> USDC
```

The core lives in [`backend/core.js`](../backend/core.js); the formats it uses are specified in
[`protocol.md`](protocol.md).

## Registry

The registry holds two kinds of listing, priced and paid the same way:

| | Package | Financial instrument |
|---|---|---|
| Identified by | Its published name (npm, PyPI, crates.io) | Its program address on Solana |
| Shown as | Its name | A display name the creator gives it (required) |
| Used by | Apps | Products, vaults and aggregators |

Each listing records its creator's wallet, its royalty terms (per 1,000 uses, per hour running, or a
share of revenue), the share passed upstream, and the listings it is built on. Upstream listings must
already be registered and may not form a cycle.

The registry also holds each app: its owner, its metering key, its USDC vault and the manifest of
listings it declares it uses. An app is charged only for what it declared.

Every registration is a signed envelope from the wallet that will own the entry.

## Ownership

A listing belongs to whoever registered it. To stop a stranger claiming a well-known name, the creator
can prove ownership from a source only they control ([`backend/verify.js`](../backend/verify.js)):

| Listing | Proof |
|---|---|
| npm package | a `"remetra": { "wallet": "<address>" }` field in the published `package.json` |
| PyPI package | a project URL that contains the wallet address |
| Any package | a `.remetra` file holding the wallet address in the root of the repository the registry lists for it |
| Instrument | the wallet is the program's **upgrade authority**, read from the chain |

A proven owner can reclaim a name that someone else registered first. A program whose upgrade authority
has been removed names no owner, so it cannot be listed.

## Metering

Metering runs where the app runs and reports **counts only**.

- The **SDK** wraps a JavaScript module or a WebAssembly instance and counts calls into it.
- The **eBPF agent** attaches kernel uprobes to functions in native libraries and counts entries, with no change to the app.

Both submit the same signed receipt. A receipt is accepted only from the app's metering key and only
with an increasing sequence number. Use of an instrument is reported the same way, by the product that
uses it; it is not read from the chain.

## Settlement

Usage accumulates until the end of an **epoch** (six hours on the live network). Settlement then:

1. prices each app's usage under each listing's terms;
2. charges the app's vault, pro rata if the vault cannot cover the period;
3. splits each charge between the listing and the listings it is built on;
4. totals what each creator is owed and commits the result to a Merkle root.

Settlement is deterministic: the same receipts and registry always produce the same root. The epoch
clock is kept in the ledger, so restarting the server never skips or delays an epoch.

## Payout

The root is published on Solana. Once it is, every payout is sent to its creator in USDC
automatically, oldest first; nobody has to ask. Each payout is checked against the published root
before it is sent, and is sent only once. A payout that fails is released and retried on the next run.
Payouts below a small minimum ($0.01 by default) are left for the creator to claim by hand.

## Trust model

Being explicit about what is and is not verified:

| Claim | How it is established |
|---|---|
| A request came from a given wallet | ed25519 signature over a canonical payload, with replay protection |
| A package or instrument belongs to its creator | a proof only the publisher or the upgrade authority can make (see [Ownership](#ownership)) |
| A receipt came from a given app | signature by the app's metering key, strictly increasing sequence |
| A payout matches the epoch's settlement | Merkle proof against the root published on chain |
| A receipt's total matches its private breakdown | zero-knowledge proof attached to the receipt |
| **An app counted its usage honestly** | **not established cryptographically**: usage is reported from the app owner's own infrastructure |
| **Funds are held and paid out correctly** | **by the operator**: vaults are held in a treasury wallet, not by an on-chain program |

Closing those last two gaps needs an independent or attested meter and an on-chain vault program.
Both are open areas of work.
