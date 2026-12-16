# API reference

The HTTP API is implemented in [`backend/api.js`](../backend/api.js) on top of the core in
[`backend/core.js`](../backend/core.js). Requests and responses are JSON. Amounts are integer
micro-dollars; times are Unix seconds.

Reads are public. Every write is a [signed envelope](protocol.md#signed-envelopes); the action name
each endpoint expects is shown beside it.

```sh
npm start                      # http://localhost:8080/api on the local test ledger
curl localhost:8080/api/health
```

## Reading

| Endpoint | Returns |
|---|---|
| `GET /health` | Which ledger is in use, whether a test faucet exists, the epoch length, whether payouts are sent automatically, whether proofs and ownership checks are required, and counts of components, epochs and pending receipts. |
| `GET /status` | A deep health check for monitors: `200 { "ok": true }` when settlement, root publishing, deposit pickup and backups are working and the treasury covers what it owes; `503` with a list of `issues` otherwise. |
| `GET /components` | Every registered package and instrument (`kind`), with its terms, creator, upstream dependencies, how many apps declare it, and calls over the last 30 days. |
| `GET /epochs` | The 50 most recent epochs: number, settlement time, payout root, total, receipt count and the root's reference. |
| `GET /apps?owner={wallet}` | The apps registered to a wallet, with manifest, vault balance, last charge and shortfall, and receipt counts. |
| `GET /apps/{appId}` | An app's name, manifest hash and last accepted receipt sequence. |
| `GET /creators/{wallet}/summary` | A creator's components and 30-day earnings, daily call totals, recent earnings and the amount claimable. |
| `GET /creators/{wallet}/payouts` | Every payout for a wallet with its amount, epoch root and Merkle proof, and the payment reference once claimed. |
| `POST /manifests/scan` | Checks a dependency list against the registry without saving anything. Body: `{ "name", "dependencies" }`. No signature. |

## Registering

### `POST /components` — action `component.register`

| Field | Type | Rule |
|---|---|---|
| `name` | string | A package's published name, up to 100 characters (scoped names are allowed), or an instrument's program address |
| `eco` | string | `npm`, `PyPI` or `crates.io` for a package; `Solana` for an instrument |
| `label` | string | The name shown in the registry. Required for an instrument. |
| `model` | string | `calls`, `hours` or `rev` (see [royalty terms](protocol.md#royalty-terms)) |
| `rate` | integer | 1 to 1,000,000,000 for `calls` and `hours`; 1 to 5,000 basis points for `rev` |
| `upstreamBps` | integer | 0 to 5000 |
| `deps` | string[] | Up to 20 already-registered components, with no cycles |

Returns `{ "component": … }`, including `verified`: how ownership was confirmed, or `null`.

With `REMETRA_VERIFY_OWNERSHIP=1`, the signing wallet must be one the package's publisher has named
(see [`backend/verify.js`](../backend/verify.js)):

| Ecosystem | Proof |
|---|---|
| npm | `"remetra": { "wallet": "<address>" }` in the published `package.json` |
| PyPI | a project URL containing the address |
| any | a file named `.remetra` containing the address, in the root of the GitHub repository the registry lists for the package |
| Solana instrument | the wallet is the program's upgrade authority, read from the chain |

A wallet that is not named gets `403` with the steps to fix it; a package or program that does not
exist gets `404`. A program whose upgrade authority has been removed cannot be listed. A proven publisher can reclaim a name that another wallet registered first.

### `POST /apps` — action `app.register`

| Field | Type | Rule |
|---|---|---|
| `name` | string | Up to 100 characters |
| `meterKey` | string | The base58 public key that will sign this app's receipts |
| `dependencies` | object | Package name to version range, 1 to 500 entries |

Returns `{ "app": … }`. The app id is the first 16 hex characters of `SHA-256(owner + ":" + name)`.
Registering the same name again from the same wallet replaces the manifest and the metering key.

## Metering

### `POST /receipts` — action `receipt.submit`

Signed by the app's **metering key**. The body is described in
[usage receipts](protocol.md#usage-receipts). Each item may carry a `zk` object with a commitment and a
proof; with `REMETRA_REQUIRE_ZK=1`, usage without a valid proof is refused.

Returns `{ "accepted": true, "seq", "metered", "ignored", "proved" }`. An item is *ignored*, not
rejected, when its component is unregistered or missing from the app's manifest.

### `POST /gate` — action `gate.check`

Signed by the app's **metering key**. Used by a locked package to ask whether it may run.
Body: `{ "appId", "components": [ …up to 50 names ] }`.

Returns `{ "app", "results": { "<name>": { "allowed", "reason"? } }, "ttl": 3600 }`. A listing is
refused only when it is registered and the app has not declared it, or the app's vault is empty;
`reason` says what to do about it. Unregistered names are always allowed.

## Money

| Endpoint | Action | Purpose |
|---|---|---|
| `POST /vault/deposit-tx` | none | Builds the unsigned deposit transaction for the owner's wallet to sign and send. Body: `{ "appId", "amountMicro" }`. |
| `POST /vault/sync` | none | Checks the chain for confirmed deposits and returns the vault balance. Deposits are also picked up automatically. |
| `POST /vault/withdraw` | `vault.withdraw` | The owner takes back vault balance that has not been charged. |
| `POST /claims` | `payout.claim` | A creator claims an epoch's payout by hand. Body field: `epoch`. A payout is paid once. Payouts are normally sent automatically (see below), so this is only needed for amounts under the automatic minimum. |
| `POST /vault/deposit` | `vault.deposit` | Test ledgers only: adds test funds. |

## Errors

A failed request returns a status code and `{ "error": "what went wrong" }`.

| Status | Meaning |
|---|---|
| `400` | A field is missing or out of range, or a proof is invalid |
| `401` | The signature is invalid, expired, or for a different action |
| `403` | The signer is not allowed to do this |
| `404` | The app, payout, package or route does not exist |
| `409` | A conflict: a name owned by another wallet, a reused nonce, a stale sequence number, a payout already claimed |
| `413` | The request body is larger than 1 MB |
| `429` | Too many requests from this address (240 reads and 40 writes per minute by default) |
| `501` | Not available on this ledger |
| `502` `503` `504` | The settlement network was unreachable, or a payment could not be covered or confirmed. Nothing was charged; retry. |

## Operations

- **Automatic payouts.** Once an epoch's root is published, every payout of at least `REMETRA_AUTOPAY_MIN` ($0.01 by default) is sent to its creator, oldest first. Anything that fails is retried every ten minutes. `REMETRA_AUTOPAY=0` turns this off.
- **Settlement clock.** The time of the last epoch is stored in the ledger, so restarting the server never delays or skips an epoch.
- **Backups.** A consistent copy of the ledger is written beside the database daily; the newest 14 are kept. `GET /admin/backup` with `Authorization: Bearer $REMETRA_ADMIN_TOKEN` downloads a fresh copy.
- **Alerts.** Set `REMETRA_ALERT_WEBHOOK` to have failures posted to Slack, Discord or a Telegram bot.

All settings are listed in [`.env.example`](../.env.example).
