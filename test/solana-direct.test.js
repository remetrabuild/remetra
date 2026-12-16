// End-to-end for the no-program ("direct") design against a local validator:
// treasury deposits, payout roots published as memos, claims paid by plain token transfer.
// Skipped unless a validator is running and `node scripts/chain-setup.js --direct` has been run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const L = require('../backend/lib');
const S = require('../backend/solana');
const { create } = require('../backend/core');

const CONFIG = path.join(__dirname, '..', 'backend', 'data', 'solana.json');
const USDC = 1_000_000;

test('direct mode: deposit, publish root, claim', async (t) => {
  if (!fs.existsSync(CONFIG)) return t.skip('no backend/data/solana.json');
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  if (cfg.kind !== 'direct') return t.skip('solana.json is not a direct-mode config');
  const chain = S.fromConfig(CONFIG), rpc = S.rpcClient(cfg.rpc);
  let start;
  try { start = await chain.read.treasury(); } catch { return t.skip('validator not reachable'); }
  const backend = S.loadKeyfile(path.join(path.dirname(CONFIG), cfg.keyfile)), mint = S.pk(cfg.mint);

  const core = create(':memory:', chain);
  const [alice, bob, carol, owner, meter] = Array.from({ length: 5 }, () => L.keypair());
  core.registerComponent(carol.pubkey, { name: 'crc-fast', eco: 'npm', model: 'calls', rate: 10000, upstreamBps: 0, deps: [], chain: 'solana' });
  core.registerComponent(bob.pubkey, { name: 'zipstream-core', eco: 'npm', model: 'calls', rate: 50000, upstreamBps: 1000, deps: ['crc-fast'], chain: 'solana' });
  core.registerComponent(alice.pubkey, { name: '@northwind/pdf-render', eco: 'npm', model: 'calls', rate: 400000, upstreamBps: 1500, deps: ['zipstream-core'], chain: 'solana' });
  const app = core.registerApp(owner.pubkey, { name: 'storefront-api', meterKey: meter.pubkey, dependencies: { '@northwind/pdf-render': '^3.1.0' } });

  // test faucet: credited only by being seen on chain, and only once
  assert.equal((await core.deposit(owner.pubkey, { appId: app.id, amountMicro: 20 * USDC })).vault, 20 * USDC);
  assert.equal((await core.syncVault(app.id)).vault, 20 * USDC);
  assert.equal(await chain.read.treasury(), start + 20 * USDC);

  // a real owner-signed deposit: the backend builds it, the owner's key signs and sends it
  const ownerKey = S.keypairFromSeed(L.b58dec(owner.seed));
  await rpc.send(backend, [S.token.transfer(backend.pub, ownerKey.pub, 100_000_000), S.token.createAta(backend.pub, ownerKey.pub, mint), S.token.mintTo(mint, S.ataOf(ownerKey.pub, mint), backend.pub, 40 * USDC)]);
  await assert.rejects(core.depositTx({ appId: app.id, amountMicro: 41 * USDC }), /less than this deposit/);
  const { message } = await core.depositTx({ appId: app.id, amountMicro: 30 * USDC });
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';   // lib's decoder caps input at key-sized strings
  let n = 0n; for (const ch of message) n = n * 58n + BigInt(A.indexOf(ch));
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const msg = Buffer.from(hex, 'hex'), wire = Buffer.concat([Buffer.from([1]), ownerKey.sign(msg), msg]);
  const sig = await rpc.call('sendTransaction', [wire.toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  for (let i = 0; i < 40 && !(await rpc.call('getSignatureStatuses', [[sig]])).value[0]?.confirmationStatus?.match(/confirmed|finalized/); i++) await new Promise((r) => setTimeout(r, 300));
  assert.equal((await core.syncVault(app.id)).vault, 50 * USDC);
  assert.equal((await core.syncVault(app.id)).vault, 50 * USDC, 'a deposit is never credited twice');
  assert.equal(await chain.read.tokens(owner.pubkey), 10 * USDC);

  // settle and publish the root
  core.ingestReceipt(meter.pubkey, { appId: app.id, seq: 1, items: [{ component: '@northwind/pdf-render', calls: 25_000 }] }, 'sig');
  const s = core.settle();
  assert.equal(s.total, 10 * USDC);
  assert.throws(() => core.claim(alice.pubkey, { epoch: s.epoch, dest: 'solana' }), /still being anchored/);
  const [done] = await core.anchor();
  const rootTx = await rpc.call('getTransaction', [done.rootRef.slice(7), { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
  assert.equal(rootTx.transaction.message.instructions[0].parsed, `remetra:v1:root:${s.epoch}:${s.root}:${10 * USDC}`);
  assert.equal(core.getApp(app.id).vault, 40 * USDC);

  // claims are plain transfers out of the treasury
  const c = await core.claim(alice.pubkey, { epoch: s.epoch, dest: 'solana' });
  assert.match(c.ref, /^solana:/);
  assert.equal(await chain.read.tokens(alice.pubkey), 8_500_000);
  assert.throws(() => core.claim(alice.pubkey, { epoch: s.epoch, dest: 'solana' }), /already claimed/);
  assert.throws(() => core.claim(bob.pubkey, { epoch: s.epoch, dest: 'robinhood' }), /Solana only/);
  await core.claim(bob.pubkey, { epoch: s.epoch, dest: 'solana' });
  await core.claim(carol.pubkey, { epoch: s.epoch, dest: 'solana' });
  assert.equal(await chain.read.tokens(bob.pubkey), 1_350_000);
  assert.equal(await chain.read.tokens(carol.pubkey), 150_000);
  assert.equal(await chain.read.treasury(), start + 40 * USDC);   // 50 in, 10 paid out

  // the treasury can never be asked to pay more than it holds
  await assert.rejects(chain.pay(s.epoch, carol.pubkey, start + 41 * USDC, 'solana'), /cannot cover/);
});
