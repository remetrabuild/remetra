# Metering SDK

The SDK in [`sdk/meter.js`](../sdk/meter.js) counts calls into the components an app uses. On an interval it
sends those counts to the API as a signed usage receipt. It has no dependencies beyond Node 24.

Only counts leave the process: never arguments, return values or user data.

```js
const { createMeter } = require('./sdk/meter');

const meter = await createMeter({
  endpoint: 'http://localhost:8080',
  appId: 'app_…',
  secretKey: process.env.REMETRA_METER_KEY,
});

const pdf = meter.wrap('@northwind/pdf-render', require('@northwind/pdf-render'));
const img = await meter.instantiateWasm('img-codec', wasmBytes, imports);

// use pdf and img exactly as before; calls are counted as they happen
```

## Options

| Option | Default | Meaning |
|---|---|---|
| `endpoint` | `https://remetra.xyz` | Base URL of the API; `/api` is appended. |
| `appId` | required | The app registered for this deployment. |
| `secretKey` | required | The app's meter key. It signs every receipt; keep it in an environment variable. |
| `flushMs` | `60000` | How often a receipt is sent. The timer is `unref`'d, so it never keeps the process alive. |
| `revenue` | `() => 0` | Optional function returning the app's revenue for the period, in micro-dollars. It may be async. |
| `prove` | `'auto'` | Attach zero-knowledge proofs to receipt items: `true` to require them, `false` to skip them, or `'auto'` to use them when the proving files are installed. |

On start, the meter reads the app's last accepted receipt sequence from `GET /apps/{appId}`, so a restarted
process carries on where it left off. It retries a few times before failing, so a short network drop
during boot does not stop the app.

## Counting

| Method | Use it for |
|---|---|
| `wrap(name, target)` | A JavaScript module or function. It returns a proxy that counts every function call and passes everything else through. Packages that already count themselves (`@remetra/gate`) are returned unchanged. |
| `instantiateWasm(name, bytes, imports)` | Instantiates WebAssembly and meters every exported function. Memories, tables and globals are untouched. |
| `wrapWasm(name, instance)` | The same, for an instance you created yourself. |
| `record(name, key?, n?)` | Manual counting, for code paths a proxy can't see. |

Each component's calls are kept in sixteen private buckets, chosen from a hash of the function name. A receipt reports
only the total and the elapsed seconds per component. With proving turned on, it also carries a proof that the total is
the sum of a committed bucket breakdown, without revealing that breakdown.

## Sending

`flush()` signs a `receipt.submit` envelope ([protocol](protocol.md#signed-envelopes)) and posts it to `POST /receipts`.
Counts are only subtracted once the API accepts the receipt. If it is rejected or the network fails, the same counts go
out with the next flush, so nothing is lost or counted twice.

`stop()` clears the timer and sends a final flush; call it on shutdown.

## Gate checks

`gate(components)` asks the API whether this app may run the named packages; locked packages use it. A refusal comes
back as an answer (`{ results: { name: { allowed: false, reason } } }`), not an error. It only throws when the API can't
be reached, so the caller decides what to do while offline.

## Tests

```sh
node --test test/sdk.test.js
```

The tests run against a local API. They cover wrapping modules, functions and WebAssembly, manual counts, keeping
counts when a receipt can't be delivered, resuming the sequence after a restart, and refusing the wrong key.
