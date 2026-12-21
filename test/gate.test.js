// The lock: a protected package runs only for an app with a funded Remetra account, and meters itself.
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
const gate = require('../gate');

let server, base;
const creator = L.keypair(), owner = L.keypair();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST = { graceMs: 120, retryMs: 60 };
const usage = (name) => api.core.listComponents().find((c) => c.name === name).calls30d;
const lib = () => ({ hello: (n) => 'hi ' + n, version: '1.0.0' });
function app(name, deps, fund = 5_000_000) {
  const key = L.keypair();
  const a = api.core.registerApp(owner.pubkey, { name, meterKey: key.pubkey, dependencies: deps });
  if (fund) api.core.deposit(owner.pubkey, { appId: a.id, amountMicro: fund });
  return { id: a.id, key, meter: () => createMeter({ endpoint: base, appId: a.id, secretKey: key.seed, flushMs: 3600000, prove: false }) };
}

test.before(async () => {
  server = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const name of ['locked-a', 'locked-b', 'locked-c', 'locked-d', 'locked-e']) api.core.registerComponent(creator.pubkey, { name, eco: 'npm', model: 'calls', rate: 100000, upstreamBps: 0, deps: [] });
});
test.afterEach(() => { gate.reset(); delete globalThis[Symbol.for('remetra.meter')]; });
test.after(() => server.close());

test('a funded app that declared the package: it runs, and its usage is metered without wrapping', async () => {
  const a = app('paid-app', { 'locked-a': '^1.0.0' });
  const pkg = gate.protect('locked-a', lib(), FAST);          // the package loads first...
  assert.equal(pkg.hello('early'), 'hi early');               // ...and works while the verdict is pending
  const meter = await a.meter();                              // ...then the app starts the SDK
  await gate.ready('locked-a', FAST);
  assert.equal(gate.status('locked-a').state, 'allowed');
  for (let i = 0; i < 9; i++) pkg.hello(i);
  assert.equal(pkg.version, '1.0.0');
  assert.equal(meter.wrap('locked-a', pkg), pkg, 'wrapping a locked package does not count it twice');
  await meter.stop();
  assert.equal(usage('locked-a'), 10, 'the early call and the nine later ones were all billed');
});

test('no Remetra SDK in the app: the package refuses to run once the grace period has passed', async () => {
  const pkg = gate.protect('locked-b', lib(), FAST);
  assert.equal(pkg.hello('x'), 'hi x');                       // grace
  await wait(450);
  assert.throws(() => pkg.hello('x'), (e) => e.code === 'REMETRA_GATE' && /has not started the Remetra SDK/.test(e.message) && /remetra\.xyz\/app/.test(e.message));
  await assert.rejects(gate.ready('locked-b', FAST), /funded Remetra account/);
  assert.equal(pkg.version, '1.0.0', 'plain values are still readable');
});

test('an app that never declared the package is refused', async () => {
  const a = app('other-app', { 'locked-a': '^1.0.0' });
  const meter = await a.meter();
  const pkg = gate.protect('locked-c', lib(), FAST);
  await assert.rejects(gate.ready('locked-c', FAST), /has not declared locked-c/);
  assert.throws(() => pkg.hello('x'), /has not declared locked-c/);
  await meter.stop();
});

test('an empty vault is refused, and the package starts working again once it is funded', async () => {
  const a = app('broke-app', { 'locked-d': '^1.0.0' }, 0);
  const meter = await a.meter();
  const pkg = gate.protect('locked-d', lib(), FAST);
  await assert.rejects(gate.ready('locked-d', FAST), /vault for "broke-app" is empty/);
  assert.throws(() => pkg.hello('x'), /Add funds/);
  api.core.deposit(owner.pubkey, { appId: a.id, amountMicro: 1_000_000 });
  await wait(400);                                            // the gate re-checks on its own
  assert.equal(pkg.hello('back'), 'hi back');
  await meter.stop();
});

test('if Remetra cannot be reached, a locked package keeps working', async () => {
  const a = app('offline-app', { 'locked-e': '^1.0.0' });
  const meter = await a.meter();
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('network down'); };
  try {
    const pkg = gate.protect('locked-e', lib(), FAST);
    await wait(450);
    assert.equal(pkg.hello('still'), 'hi still');
    assert.equal(gate.status('locked-e').state, 'pending');
  } finally { global.fetch = realFetch; }
  await meter.stop();
});

test('the check must be signed by the app\'s own metering key, and unlisted packages are never blocked', async () => {
  const a = app('key-app', { 'locked-a': '^1.0.0' });
  const post = async (kp, components) => { const r = await fetch(base + '/api/gate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(L.signed(kp, 'gate.check', { appId: a.id, components })) }); return [r.status, await r.json()]; };
  const [s1, wrong] = await post(L.keypair(), ['locked-a']);
  assert.equal(s1, 403); assert.match(wrong.error, /metering key/);
  const [s2, ok] = await post(a.key, ['locked-a', 'not-on-remetra']);
  assert.equal(s2, 200);
  assert.deepEqual([ok.results['locked-a'].allowed, ok.results['not-on-remetra'].allowed], [true, true]);
  const stranger = await createMeter({ endpoint: base, appId: a.id, secretKey: L.keypair().seed, flushMs: 3600000, prove: false });
  assert.equal((await stranger.gate(['locked-a'])).results['locked-a'].allowed, false, 'someone else\'s app id is no use without its key');
  await stranger.stop().catch(() => {});
});
