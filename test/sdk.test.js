// The metering SDK against the real API, in-process on a random port with an in-memory ledger.
process.env.REMETRA_DB = ':memory:';
delete process.env.REMETRA_CHAIN;
delete process.env.REMETRA_REQUIRE_ZK;
delete process.env.REMETRA_VERIFY_OWNERSHIP;
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const L = require('../backend/lib');
const api = require('../backend/api');
const { createMeter } = require('../sdk/meter');

// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)
//         (func (export "mul") (param i32 i32) (result i32) local.get 0 local.get 1 i32.mul))
const WASM = Buffer.from('0061736d0100000001070160027f7f017f0303020000070d0203616464000003' + '6d756c00010a11020700200020016a0b0700200020016c0b', 'hex');

let server, base, app;
const creator = L.keypair(), owner = L.keypair(), meterKey = L.keypair();
const usage = (name) => api.core.listComponents().find((c) => c.name === name).calls30d;
const meterFor = (extra = {}) => createMeter({ endpoint: base, appId: app.id, secretKey: meterKey.seed, flushMs: 3600000, prove: false, ...extra });

test.before(async () => {
  server = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const name of ['text-utils', 'img-codec', 'by-hand']) api.core.registerComponent(creator.pubkey, { name, eco: 'npm', model: 'calls', rate: 100000, upstreamBps: 0, deps: [] });
  app = api.core.registerApp(owner.pubkey, { name: 'metered-app', meterKey: meterKey.pubkey, dependencies: { 'text-utils': '^1.0.0', 'img-codec': '^1.0.0', 'by-hand': '^1.0.0', 'not-registered': '^1.0.0' } });
});
test.after(() => server.close());

test('wrapping a module counts calls and leaves its behaviour alone', async () => {
  const meter = await meterFor();
  class Counter { constructor() { this.n = 0; } bump() { return ++this.n; } }
  const lib = meter.wrap('text-utils', { upper: (s) => s.toUpperCase(), version: '1.2.3', counter: new Counter(), join(...parts) { return parts.join(this.sep); }, sep: '-' });
  assert.equal(lib.upper('abc'), 'ABC');
  assert.equal(lib.version, '1.2.3', 'non-function properties pass through');
  assert.equal(lib.join('a', 'b'), 'a-b', '`this` still refers to the module');
  for (let i = 0; i < 97; i++) lib.upper('x');
  const r = await meter.stop();
  assert.deepEqual([r.accepted, r.metered, r.ignored], [true, 1, 0]);
  assert.equal(usage('text-utils'), 99);
});

test('a plain function can be wrapped too', async () => {
  const meter = await meterFor();
  const double = meter.wrap('text-utils', function double(n) { return n * 2; });
  assert.equal(double(21), 42);
  await meter.stop();
  assert.equal(usage('text-utils'), 100);
});

test('WebAssembly exports are metered', async () => {
  const meter = await meterFor();
  const codec = await meter.instantiateWasm('img-codec', WASM);
  let sum = 0;
  for (let i = 0; i < 5; i++) sum += codec.add(i, 10);
  for (let i = 0; i < 3; i++) sum += codec.mul(i, 2);
  assert.equal(sum, 66, 'the module still computes correctly');
  await meter.stop();
  assert.equal(usage('img-codec'), 8);
});

test('record() adds usage by hand, and unregistered components are ignored rather than rejected', async () => {
  const meter = await meterFor();
  meter.record('by-hand', 'batch', 250);
  meter.record('not-registered', 'x', 9);
  const r = await meter.stop();
  assert.deepEqual([r.metered, r.ignored], [1, 1]);
  assert.equal(usage('by-hand'), 250);
});

test('nothing to send resolves to null', async () => {
  const meter = await meterFor();
  assert.equal(await meter.flush(), null);
  await meter.stop();
});

test('if a receipt cannot be delivered, the counts are kept and sent later', async () => {
  const meter = await meterFor();
  const lib = meter.wrap('by-hand', { run: () => 1 });
  for (let i = 0; i < 40; i++) lib.run();
  const before = usage('by-hand');
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('network down'); };
  await assert.rejects(meter.flush(), /network down/);
  global.fetch = realFetch;
  assert.equal(usage('by-hand'), before, 'nothing was counted while offline');
  for (let i = 0; i < 2; i++) lib.run();
  await meter.stop();
  assert.equal(usage('by-hand'), before + 42, 'every call arrived, once');
});

test('a new meter resumes the receipt sequence, so a restart never replays or collides', async () => {
  const seqBefore = api.core.getApp(app.id).lastSeq;
  const meter = await meterFor();
  meter.record('by-hand', 'x', 1);
  const r = await meter.stop();
  assert.equal(r.seq, seqBefore + 1);
});

test('the wrong key is refused', async () => {
  const wrong = await createMeter({ endpoint: base, appId: app.id, secretKey: L.keypair().seed, flushMs: 3600000, prove: false });
  wrong.record('by-hand', 'x', 1);
  await assert.rejects(wrong.stop(), /metering key/);
});
