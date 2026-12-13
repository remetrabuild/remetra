// Financial instruments: contracts on Elysium listed by address, paid exactly as packages are.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../backend/lib');
const { create } = require('../backend/core');
const verify = require('../backend/verify');

const A = (b) => '0x' + Buffer.alloc(20, b).toString('hex');
const STRATEGY = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01', FEED = A(0x22);
const quant = A(0xa1), dataGuy = A(0xa2), fundOwner = A(0xa3);
const terms = (o) => ({ eco: 'Elysium', model: 'rev', rate: 500, upstreamBps: 0, deps: [], ...o });

test('an instrument is listed by contract address with a display name, in any letter case', () => {
  const core = create(':memory:');
  const c = core.registerComponent(quant, terms({ name: STRATEGY, label: 'Momentum strategy' }));
  assert.deepEqual([c.name, c.kind, c.label, c.eco], [STRATEGY.toLowerCase(), 'instrument', 'Momentum strategy', 'Elysium']);
  assert.equal(core.getComponent(STRATEGY.toUpperCase().replace('0X', '0x')).name, STRATEGY.toLowerCase(), 'found whatever the case');
  assert.equal(core.listComponents().length, 1);

  assert.throws(() => core.registerComponent(quant, terms({ name: 'not-an-address', label: 'x' })), /contract address/);
  assert.throws(() => core.registerComponent(quant, terms({ name: A(0x33) })), /give the instrument a name/);
  assert.throws(() => core.registerComponent(quant, terms({ name: A(0x33), label: '<b>x</b>' })), /plain text/);
  assert.throws(() => core.registerComponent(quant, { name: A(0x33), eco: 'npm', model: 'calls', rate: 1, upstreamBps: 0, deps: [] }), /invalid package name/, 'an address is not a package name');
  assert.throws(() => core.registerComponent(dataGuy, terms({ name: STRATEGY.toLowerCase(), label: 'Mine now' })), /registered to another wallet/);
  // packages are unaffected
  const p = core.registerComponent(quant, { name: 'some-package', eco: 'npm', model: 'calls', rate: 400000, upstreamBps: 0, deps: [] });
  assert.deepEqual([p.kind, p.label], ['package', '']);
});

test('a product that uses instruments pays them, and they pay the instruments they are built on', () => {
  const core = create(':memory:'), meter = L.keypair();
  core.registerComponent(dataGuy, terms({ name: FEED, label: 'Volatility feed', model: 'calls', rate: 100000 }));
  // the strategy takes 5% of the product's fees and passes 20% of that to the feed it is built on
  core.registerComponent(quant, terms({ name: STRATEGY, label: 'Momentum strategy', upstreamBps: 2000, deps: [FEED.toUpperCase().replace('0X', '0x')] }));
  const fund = core.registerApp(fundOwner, { name: 'alpha-vault', meterKey: meter.pubkey, dependencies: { [STRATEGY]: '*' } });   // declared in mixed case
  assert.deepEqual(Object.keys(fund.dependencies), [STRATEGY.toLowerCase()]);
  assert.equal(core.scanManifest({ name: 'x', dependencies: { [STRATEGY]: '*', 'left-alone': '1.0.0' } }).rows.filter((r) => r.component).length, 1);
  core.deposit(fundOwner, { appId: fund.id, amountMicro: 100_000_000 });

  // the vault earned $1,000 in fees this period and reports it, naming the strategy in mixed case
  core.ingestReceipt(meter.pubkey, { appId: fund.id, seq: 1, revenueMicro: 1_000_000_000, items: [{ component: STRATEGY, calls: 0, seconds: 60 }] }, 'sig');
  const s = core.settle();
  assert.equal(s.total, 50_000_000, '5% of $1,000');
  assert.equal(core.payoutsFor(quant)[0].amount, 40_000_000, 'the strategy keeps $40');
  assert.equal(core.payoutsFor(dataGuy)[0].amount, 10_000_000, 'the feed it is built on gets $10');
  assert.equal(core.getApp(fund.id).vault, 50_000_000);
  assert.equal(core.gateCheck(meter.pubkey, { appId: fund.id, components: [STRATEGY] }).results[STRATEGY].allowed, true);
});

test('an instrument belongs to the wallet its contract names as owner or admin', async () => {
  const pad = (addr) => '0x' + '0'.repeat(24) + addr.slice(2).toLowerCase();
  // a stand-in network: one Ownable contract, one with admin(), one with neither, and one empty address
  const chain = {
    [A(1)]: { code: '0x60', '0x8da5cb5b': pad(quant) },
    [A(2)]: { code: '0x60', '0xf851a440': pad(quant) },
    [A(3)]: { code: '0x60' },
    [A(4)]: { code: '0x' },
  };
  const fetchImpl = async (url, opts) => {
    const { method, params } = JSON.parse(opts.body);
    const c = chain[(method === 'eth_getCode' ? params[0] : params[0].to).toLowerCase()] || { code: '0x' };
    const out = method === 'eth_getCode' ? { result: c.code } : c[params[0].data] ? { result: c[params[0].data] } : { error: { message: 'execution reverted' } };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, ...out }) };
  };
  const v = verify.create(fetchImpl), rpc = 'http://rpc.test';
  assert.deepEqual(await v.ownership('Elysium', A(1), quant, rpc), { exists: true, verified: true, method: 'contract owner()' });
  assert.deepEqual(await v.ownership('Elysium', A(1), quant.toUpperCase().replace('0X', '0x'), rpc), { exists: true, verified: true, method: 'contract owner()' }, 'letter case does not matter');
  assert.deepEqual(await v.ownership('Elysium', A(2), quant, rpc), { exists: true, verified: true, method: 'contract admin()' });
  assert.deepEqual(await v.ownership('Elysium', A(1), dataGuy, rpc), { exists: true, verified: false }, 'someone else cannot list it');
  assert.deepEqual(await v.ownership('Elysium', A(3), quant, rpc), { exists: true, verified: false }, 'a contract that names no owner cannot be claimed');
  assert.deepEqual(await v.ownership('Elysium', A(4), quant, rpc), { exists: false, verified: false }, 'no contract at that address');
  assert.equal((await v.ownership('Elysium', A(1), quant, '')).offline, true, 'needs the network');
});

test('on Solana an instrument is a program, listed by its address and owned by its upgrade authority', async () => {
  const core = create(':memory:'), meter = L.keypair();
  const builder = L.keypair().pubkey, fund = L.keypair().pubkey, PROGRAM = L.keypair().pubkey;
  const c = core.registerComponent(builder, { name: PROGRAM, label: 'Momentum strategy', eco: 'Solana', model: 'rev', rate: 500, upstreamBps: 0, deps: [] });
  assert.deepEqual([c.name, c.kind, c.label, c.eco], [PROGRAM, 'instrument', 'Momentum strategy', 'Solana']);
  assert.throws(() => core.registerComponent(builder, { name: 'not-an-address', label: 'x', eco: 'Solana', model: 'rev', rate: 500, upstreamBps: 0, deps: [] }), /program address/);
  assert.throws(() => core.registerComponent(builder, { name: A(0x44), label: 'x', eco: 'Solana', model: 'rev', rate: 500, upstreamBps: 0, deps: [] }), /program address/, 'an EVM address is not a Solana program');
  const app = core.registerApp(fund, { name: 'alpha-vault', meterKey: meter.pubkey, dependencies: { [PROGRAM]: '*' } });
  core.deposit(fund, { appId: app.id, amountMicro: 100_000_000 });
  core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, revenueMicro: 1_000_000_000, items: [{ component: PROGRAM, calls: 0, seconds: 60 }] }, 'sig');
  assert.equal(core.settle().total, 50_000_000);
  assert.equal(core.payoutsFor(builder)[0].amount, 50_000_000);
  assert.equal(core.status().instrument, 'Solana');

  // ownership: a stand-in network with an upgradeable program, a final one, an old-style one and an empty address
  const raw = (s) => L.b58dec(s), LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
  const pd = L.keypair().pubkey, pdFinal = L.keypair().pubkey, FINAL = L.keypair().pubkey, OLD = L.keypair().pubkey, EMPTY = L.keypair().pubkey;
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const programAcc = (dataAddr) => ({ owner: LOADER, executable: true, data: Buffer.concat([u32(2), raw(dataAddr)]) });
  const dataAcc = (authority) => ({ owner: LOADER, executable: false, data: Buffer.concat([u32(3), Buffer.alloc(8), authority ? Buffer.concat([Buffer.from([1]), raw(authority)]) : Buffer.alloc(33), Buffer.alloc(8)]) });
  const net = { [PROGRAM]: programAcc(pd), [pd]: dataAcc(builder), [FINAL]: programAcc(pdFinal), [pdFinal]: dataAcc(null), [OLD]: { owner: 'BPFLoader2111111111111111111111111111111111', executable: true, data: Buffer.alloc(8) } };
  const fetchImpl = async (url, opts) => { const a = net[JSON.parse(opts.body).params[0]]; return { ok: true, status: 200, json: async () => ({ result: { value: a ? { owner: a.owner, executable: a.executable, data: [a.data.toString('base64'), 'base64'] } : null } }) }; };
  const v = verify.create(fetchImpl), rpc = 'http://rpc.test';
  assert.deepEqual(await v.ownership('Solana', PROGRAM, builder, rpc), { exists: true, verified: true, method: 'program upgrade authority' });
  assert.deepEqual(await v.ownership('Solana', PROGRAM, fund, rpc), { exists: true, verified: false }, 'someone else cannot list it');
  assert.deepEqual(await v.ownership('Solana', FINAL, builder, rpc), { exists: true, verified: false }, 'a program with no upgrade authority cannot be claimed');
  assert.deepEqual(await v.ownership('Solana', OLD, builder, rpc), { exists: true, verified: false }, 'a non-upgradeable program names no owner');
  assert.deepEqual(await v.ownership('Solana', EMPTY, builder, rpc), { exists: false, verified: false });
  assert.deepEqual(await v.ownership('Solana', builder, builder, rpc), { exists: false, verified: false }, 'a wallet is not a program');
  assert.equal((await v.ownership('Solana', PROGRAM, builder, '')).offline, true);
});
