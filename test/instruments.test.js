// Financial instruments: programs on Solana listed by address, paid exactly as packages are.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../backend/lib');
const { create } = require('../backend/core');
const verify = require('../backend/verify');

const addr = () => L.keypair().pubkey;
const STRATEGY = addr(), FEED = addr();
const quant = addr(), dataGuy = addr(), fundOwner = addr();
const terms = (o) => ({ eco: 'Solana', model: 'rev', rate: 500, upstreamBps: 0, deps: [], ...o });

test('an instrument is listed by its program address, with a display name', () => {
  const core = create(':memory:');
  const c = core.registerComponent(quant, terms({ name: STRATEGY, label: 'Momentum strategy' }));
  assert.deepEqual([c.name, c.kind, c.label, c.eco], [STRATEGY, 'instrument', 'Momentum strategy', 'Solana']);
  assert.equal(core.listComponents().length, 1);
  assert.equal(core.status().instrument, 'Solana');

  const other = addr();
  assert.throws(() => core.registerComponent(quant, terms({ name: 'not-an-address', label: 'x' })), /program address/);
  assert.throws(() => core.registerComponent(quant, terms({ name: L.b58enc(Buffer.alloc(20, 9)), label: 'x' })), /program address/, 'too short to be a program');
  assert.throws(() => core.registerComponent(quant, terms({ name: other })), /give the instrument a name/);
  assert.throws(() => core.registerComponent(quant, terms({ name: other, label: '<b>x</b>' })), /plain text/);
  assert.throws(() => core.registerComponent(dataGuy, terms({ name: STRATEGY, label: 'Mine now' })), /registered to another wallet/);
  // packages are unaffected
  const p = core.registerComponent(quant, { name: 'some-package', eco: 'npm', model: 'calls', rate: 400000, upstreamBps: 0, deps: [] });
  assert.deepEqual([p.kind, p.label], ['package', '']);
});

test('a product that uses instruments pays them, and they pay the instruments they are built on', () => {
  const core = create(':memory:'), meter = L.keypair();
  core.registerComponent(dataGuy, terms({ name: FEED, label: 'Volatility feed', model: 'calls', rate: 100000 }));
  // the strategy takes 5% of the product's fees and passes 20% of that to the feed it is built on
  core.registerComponent(quant, terms({ name: STRATEGY, label: 'Momentum strategy', upstreamBps: 2000, deps: [FEED] }));
  const fund = core.registerApp(fundOwner, { name: 'alpha-vault', meterKey: meter.pubkey, dependencies: { [STRATEGY]: '*' } });
  assert.equal(core.scanManifest({ name: 'x', dependencies: { [STRATEGY]: '*', 'left-alone': '1.0.0' } }).rows.filter((r) => r.component).length, 1);
  core.deposit(fundOwner, { appId: fund.id, amountMicro: 100_000_000 });

  // the vault earned $1,000 in fees this period and reports it
  core.ingestReceipt(meter.pubkey, { appId: fund.id, seq: 1, revenueMicro: 1_000_000_000, items: [{ component: STRATEGY, calls: 0, seconds: 60 }] }, 'sig');
  const s = core.settle();
  assert.equal(s.total, 50_000_000, '5% of $1,000');
  assert.equal(core.payoutsFor(quant)[0].amount, 40_000_000, 'the strategy keeps $40');
  assert.equal(core.payoutsFor(dataGuy)[0].amount, 10_000_000, 'the feed it is built on gets $10');
  assert.equal(core.getApp(fund.id).vault, 50_000_000);
  assert.equal(core.gateCheck(meter.pubkey, { appId: fund.id, components: [STRATEGY] }).results[STRATEGY].allowed, true);
});

test('an instrument belongs to its program\'s upgrade authority, read from the chain', async () => {
  // a stand-in network: an upgradeable program, a final one, an old-style one and an empty address
  const raw = (s) => L.b58dec(s), LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
  const PROGRAM = addr(), pd = addr(), pdFinal = addr(), FINAL = addr(), OLD = addr(), EMPTY = addr();
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const programAcc = (dataAddr) => ({ owner: LOADER, executable: true, data: Buffer.concat([u32(2), raw(dataAddr)]) });
  const dataAcc = (authority) => ({ owner: LOADER, executable: false, data: Buffer.concat([u32(3), Buffer.alloc(8), authority ? Buffer.concat([Buffer.from([1]), raw(authority)]) : Buffer.alloc(33), Buffer.alloc(8)]) });
  const net = { [PROGRAM]: programAcc(pd), [pd]: dataAcc(quant), [FINAL]: programAcc(pdFinal), [pdFinal]: dataAcc(null), [OLD]: { owner: 'BPFLoader2111111111111111111111111111111111', executable: true, data: Buffer.alloc(8) } };
  const fetchImpl = async (url, opts) => { const a = net[JSON.parse(opts.body).params[0]]; return { ok: true, status: 200, json: async () => ({ result: { value: a ? { owner: a.owner, executable: a.executable, data: [a.data.toString('base64'), 'base64'] } : null } }) }; };
  const v = verify.create(fetchImpl), rpc = 'http://rpc.test';
  assert.deepEqual(await v.ownership('Solana', PROGRAM, quant, rpc), { exists: true, verified: true, method: 'program upgrade authority' });
  assert.deepEqual(await v.ownership('Solana', PROGRAM, dataGuy, rpc), { exists: true, verified: false }, 'someone else cannot list it');
  assert.deepEqual(await v.ownership('Solana', FINAL, quant, rpc), { exists: true, verified: false }, 'a program with no upgrade authority cannot be claimed');
  assert.deepEqual(await v.ownership('Solana', OLD, quant, rpc), { exists: true, verified: false }, 'a non-upgradeable program names no owner');
  assert.deepEqual(await v.ownership('Solana', EMPTY, quant, rpc), { exists: false, verified: false });
  assert.deepEqual(await v.ownership('Solana', quant, quant, rpc), { exists: false, verified: false }, 'a wallet is not a program');
  assert.equal((await v.ownership('Solana', PROGRAM, quant, '')).offline, true, 'needs the network');
});
