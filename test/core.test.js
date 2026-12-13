// Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../backend/lib');
const { create } = require('../backend/core');

const K = () => L.keypair();
function world() {
  const core = create(':memory:');
  const alice = K(), bob = K(), carol = K(), owner = K(), meter = K();
  core.registerComponent(carol.pubkey, { name: 'crc-fast', eco: 'npm', model: 'calls', rate: 10000, upstreamBps: 0, deps: [] });
  core.registerComponent(bob.pubkey, { name: 'zipstream-core', eco: 'npm', model: 'calls', rate: 50000, upstreamBps: 1000, deps: ['crc-fast'] });
  core.registerComponent(alice.pubkey, { name: '@northwind/pdf-render', eco: 'npm', model: 'calls', rate: 400000, upstreamBps: 1500, deps: ['zipstream-core'] });
  const app = core.registerApp(owner.pubkey, { name: 'storefront-api', meterKey: meter.pubkey, dependencies: { '@northwind/pdf-render': '^3.1.0', 'left-alone': '^1.0.0' } });
  return { core, alice, bob, carol, owner, meter, app };
}

test('base58 and signatures round-trip; tampering is rejected', () => {
  const kp = K(), env = L.signed(kp, 'x.test', { a: 1, b: [2, { c: 3 }] });
  assert.equal(L.b58enc(L.b58dec(kp.pubkey)), kp.pubkey);
  assert.equal(L.verify(env.pubkey, env.payload, env.sig), true);
  assert.equal(L.verify(env.pubkey, { ...env.payload, a: 2 }, env.sig), false);
  assert.equal(L.verify(K().pubkey, env.payload, env.sig), false);
});

test('merkle proofs verify for every leaf and fail for a wrong amount', () => {
  for (const n of [1, 2, 3, 5, 8]) {
    const w = Array.from({ length: n }, () => K().pubkey);
    const leaves = w.map((k, i) => L.leafHash(7, k, 100 + i)), root = L.merkleRoot(leaves);
    leaves.forEach((leaf, i) => assert.equal(L.merkleVerify(leaf, L.merkleProof(leaves, i), root), true));
    assert.equal(L.merkleVerify(L.leafHash(7, w[0], 999), L.merkleProof(leaves, 0), root), false);
  }
});

test('merkle root matches the fixed vector for 32-byte keys', () => {
  const w = [1, 2, 3].map((b) => L.b58enc(Buffer.alloc(32, b)));
  const leaves = [8_500_000, 1_350_000, 150_000].map((a, i) => L.leafHash(7, w[i], a));
  assert.equal(L.merkleRoot(leaves), VECTOR_ROOT);
});
const VECTOR_ROOT = 'a4bc409acbd6caeee1701925d295d5df42fe4c12dc61da471854efe47f3d15f7';

test('split pays the tree and conserves every micro-dollar', () => {
  const { core, alice, bob, carol } = world();
  const parts = core.split('@northwind/pdf-render', 100_000_000);
  assert.equal(parts.reduce((s, p) => s + p.amount, 0), 100_000_000);
  const by = Object.fromEntries(parts.map((p) => [p.creator, p.amount]));
  assert.equal(by[alice.pubkey], 85_000_000);
  assert.equal(by[bob.pubkey], 13_500_000);
  assert.equal(by[carol.pubkey], 1_500_000);
});

test('registry rules: ownership, unknown deps and cycles', () => {
  const { core, alice, bob } = world();
  assert.throws(() => core.registerComponent(bob.pubkey, { name: '@northwind/pdf-render', eco: 'npm', model: 'calls', rate: 1, upstreamBps: 0, deps: [] }), /another wallet/);
  assert.throws(() => core.registerComponent(alice.pubkey, { name: 'new-one', eco: 'npm', model: 'calls', rate: 1, upstreamBps: 0, deps: ['nope'] }), /not registered/);
  assert.throws(() => core.registerComponent(bob.pubkey, { name: 'crc-fast', eco: 'npm', model: 'calls', rate: 1, upstreamBps: 0, deps: [] }), /another wallet/);
  const carolKey = core.getComponent('crc-fast').creator;
  assert.throws(() => core.registerComponent(carolKey, { name: 'crc-fast', eco: 'npm', model: 'calls', rate: 1, upstreamBps: 100, deps: ['@northwind/pdf-render'] }), /cycle/);
});

test('receipts: wrong key, replayed sequence and unregistered components', () => {
  const { core, meter, app } = world();
  const item = [{ component: '@northwind/pdf-render', calls: 1000 }, { component: 'left-alone', calls: 5000 }, { component: 'crc-fast', calls: 9 }];
  assert.throws(() => core.ingestReceipt(K().pubkey, { appId: app.id, seq: 1, items: item }, 'sig'), /metering key/);
  const r = core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, items: item }, 'sig');
  assert.deepEqual([r.metered, r.ignored], [1, 2]);   // unregistered dep and undeclared component are not metered
  assert.throws(() => core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, items: item }, 'sig'), /sequence/);
});

test('settle then claim: vault debit equals payouts, proofs verify, no double claim', () => {
  const { core, alice, bob, carol, owner, meter, app } = world();
  core.deposit(owner.pubkey, { appId: app.id, amountMicro: 50_000_000 });
  core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, items: [{ component: '@northwind/pdf-render', calls: 25_000 }] }, 'sig');   // 25 * $0.40 = $10
  const s = core.settle();
  assert.equal(s.total, 10_000_000);
  assert.equal(core.getApp(app.id).vault, 40_000_000);
  const pays = [alice, bob, carol].map((k) => core.payoutsFor(k.pubkey)[0]);
  assert.equal(pays.reduce((t, p) => t + p.amount, 0), 10_000_000);
  pays.forEach((p, i) => assert.equal(L.merkleVerify(L.leafHash(s.epoch, [alice, bob, carol][i].pubkey, p.amount), p.proof, s.root), true));
  assert.throws(() => core.claim(alice.pubkey, { epoch: s.epoch, dest: 'another-network' }), /locally only/);
  const c = core.claim(alice.pubkey, { epoch: s.epoch });
  assert.equal(c.amount, 8_500_000);
  assert.throws(() => core.claim(alice.pubkey, { epoch: s.epoch }), /already claimed/);
  assert.throws(() => core.claim(K().pubkey, { epoch: s.epoch }), /no payout/);
  assert.equal(core.settle(), null);   // nothing left to settle
  assert.equal(core.creatorSummary(alice.pubkey).claimable, 0);
  assert.equal(core.creatorSummary(bob.pubkey).claimable, 1_350_000);
});

test('an underfunded vault pays pro rata and never goes negative', () => {
  const { core, owner, meter, app, alice, bob, carol } = world();
  core.deposit(owner.pubkey, { appId: app.id, amountMicro: 4_000_000 });
  core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, items: [{ component: '@northwind/pdf-render', calls: 25_000 }] }, 'sig');
  const s = core.settle();
  assert.equal(s.total, 4_000_000);
  assert.equal(core.getApp(app.id).vault, 0);
  assert.equal(core.listApps(owner.pubkey)[0].lastCharge.shortfall, 6_000_000);
  assert.equal([alice, bob, carol].reduce((t, k) => t + core.payoutsFor(k.pubkey)[0].amount, 0), 4_000_000);
});

test('nonces cannot be reused', () => {
  const { core } = world(), kp = K();
  const ts = Math.floor(Date.now() / 1000);
  core.useNonce(kp.pubkey, 'abcdef123456', ts);
  assert.throws(() => core.useNonce(kp.pubkey, 'abcdef123456', ts), /already used/);
});

test('the epoch clock survives restarts: it settles once a period has passed, not on a timer from boot', () => {
  const { core, owner, meter, app } = world();
  core.deposit(owner.pubkey, { appId: app.id, amountMicro: 50_000_000 });
  assert.equal(core.tick(3600), null);                       // first run only starts the clock
  core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, items: [{ component: '@northwind/pdf-render', calls: 25_000 }] }, 'sig');
  assert.equal(core.tick(3600), null);                       // not due yet
  core.db.prepare("UPDATE meta SET v = ? WHERE k = 'epoch_mark'").run(String(Math.floor(Date.now() / 1000) - 3601));
  assert.equal(core.tick(3600).total, 10_000_000);           // due: settles
  assert.equal(core.tick(3600), null);                       // and not again until the next period
});

test('automatic payouts: everything due is paid once, dust is left to claim by hand, a failure is retried', async () => {
  const { core, alice, bob, carol, owner, meter, app } = world();
  core.deposit(owner.pubkey, { appId: app.id, amountMicro: 50_000_000 });
  core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, items: [{ component: '@northwind/pdf-render', calls: 25_000 }] }, 'sig');
  const s = core.settle();
  const first = await core.payAll(1_000_000);   // carol's $0.15 is under the $1 minimum
  assert.deepEqual(first.paid.map((p) => p.amount).sort((a, b) => a - b), [1_350_000, 8_500_000]);
  assert.equal(first.failed.length, 0);
  assert.equal(core.creatorSummary(alice.pubkey).claimable, 0);
  assert.equal(core.creatorSummary(carol.pubkey).claimable, 150_000);
  assert.throws(() => core.claim(alice.pubkey, { epoch: s.epoch }), /already claimed/);   // cannot be taken twice
  assert.equal((await core.payAll(1_000_000)).paid.length, 0);                              // nothing is paid twice
  assert.equal(core.claim(carol.pubkey, { epoch: s.epoch }).amount, 150_000);              // dust is still claimable by hand
  assert.equal(core.liabilities(), 40_000_000);                                            // only the vault remains owed

  // a chain that fails once: the payout is released, reported, and paid on the next run
  let fails = 1;
  const flaky = { ...require('../backend/chain').local, name: 'flaky', pay: () => { if (fails-- > 0) throw new Error('network down'); return 'ref:ok'; } };
  const c2 = create(':memory:', flaky), cr = K(), ow = K(), mk = K();
  c2.registerComponent(cr.pubkey, { name: 'solo', eco: 'npm', model: 'calls', rate: 1_000_000, upstreamBps: 0, deps: [] });
  const a2 = c2.registerApp(ow.pubkey, { name: 'a', meterKey: mk.pubkey, dependencies: { solo: '^1.0.0' } });
  c2.deposit(ow.pubkey, { appId: a2.id, amountMicro: 5_000_000 });
  c2.ingestReceipt(mk.pubkey, { appId: a2.id, seq: 1, items: [{ component: 'solo', calls: 2_000 }] }, 'sig');
  c2.settle();
  const bad = await c2.payAll();
  assert.equal(bad.paid.length, 0); assert.match(bad.failed[0].error, /network down/);
  assert.equal(c2.creatorSummary(cr.pubkey).claimable, 2_000_000);   // still owed
  const good = await c2.payAll();
  assert.deepEqual(good.paid.map((p) => [p.amount, p.ref]), [[2_000_000, 'ref:ok']]);
});
