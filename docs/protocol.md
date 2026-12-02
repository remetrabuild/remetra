# Protocol

This document specifies the formats Remetra components exchange. The reference implementation of the
primitives is [`backend/lib.js`](../backend/lib.js); the tests in [`test/`](../test) pin the behaviour described here.

## Keys

A participant is identified by an **ed25519 public key**, written in base58 (Bitcoin alphabet) — the
same encoding as a Solana address. A creator's key is where their payouts go. An app has two keys: the
owner's wallet, and a separate **metering key** that only signs usage receipts.

## Signed envelopes

Every state-changing request is an envelope:

```json
{
  "payload": { "action": "component.register", "ts": 1795850000, "nonce": "9f2c…", "…": "action fields" },
  "pubkey":  "base58 ed25519 public key",
  "sig":     "base58 ed25519 signature"
}
```

The signature is over the UTF-8 bytes of:

```
"REMETRA:" + canonical(payload)
```

`canonical` is JSON with object keys sorted lexicographically at every level, no insignificant
whitespace, and arrays in their given order, so signer and verifier always hash identical bytes.

A verifier rejects an envelope when:

- `payload.action` is not the action the endpoint expects (a signature cannot be replayed against another endpoint);
- `payload.ts` is more than 300 seconds from the verifier's clock;
- the `(pubkey, nonce)` pair has been seen before;
- the signature does not verify.

## Money

All amounts are **integers in micro-dollars** (10⁻⁶ USD), which is also the base unit of USDC. No
floating-point arithmetic is used anywhere in settlement.

## Royalty terms

| Model | `rate` means | Charge for a period |
|---|---|---|
| `calls` | micro-dollars per 1,000 calls | `floor(calls × rate / 1000)` |
| `hours` | micro-dollars per instance-hour | `floor(seconds × rate / 3600)` |
| `rev` | basis points of reported revenue | `floor(revenue × rate / 10000)` |

A component also declares `upstreamBps` (0–5000): the share of what it earns that is passed to the
registered components it depends on.

## Upstream split

When a component is owed `amount`:

1. `pool = floor(amount × upstreamBps / 10000)`
2. Each registered dependency receives `each = floor(pool / dependencyCount)`, and is then split the same way, recursively, to a depth of 3.
3. The component keeps `amount − each × dependencyCount`.

Rounding remainders stay with the component that was paying, so the parts always sum to exactly `amount`.

## Usage receipts

A receipt is a signed envelope with action `receipt.submit`, signed by the app's metering key:

```json
{
  "appId": "16 hex characters",
  "seq": 42,
  "items": [ { "component": "my-package", "calls": 25000, "seconds": 60 } ],
  "revenueMicro": 0
}
```

`seq` must be strictly greater than the app's last accepted sequence number, so receipts cannot be
replayed or reordered. A receipt item is metered only if the component is registered **and** appears
in the app's declared manifest; anything else is ignored.

## Payout tree

Each epoch produces one payout per creator. Payouts are committed to a Merkle tree:

```
leaf = SHA-256( "remetra-payout" ‖ epoch (u64 LE) ‖ wallet (32 bytes) ‖ amount (u64 LE) )
node = SHA-256( left ‖ right )
```

Leaves are ordered by wallet address (base58, ascending). A level with an odd number of nodes pairs
its last node with itself. A proof is the list of sibling hashes from leaf to root, each tagged with
whether the sibling is on the left.

A leaf is 55 bytes and an interior node is 64, so a leaf can never be mistaken for a node.

The epoch's root is published on Solana before any payout is made; a creator's claim is valid only
if their leaf verifies against it.
