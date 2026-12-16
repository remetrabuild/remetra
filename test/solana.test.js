// Solana encoding, checked offline: keys, program-derived addresses and transaction messages.
// Everything here is built with Node built-ins, so it is worth pinning.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const L = require('../backend/lib');
const S = require('../backend/solana');

const USDC = S.pk('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

test('a key from a seed matches the signing keys used everywhere else', () => {
  const seed = crypto.randomBytes(32);
  const k = S.keypairFromSeed(seed);
  assert.equal(k.address, L.keypair(L.b58enc(seed)).pubkey);
  const msg = Buffer.from('hello');
  assert.ok(crypto.verify(null, msg, crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), k.pub]), format: 'der', type: 'spki' }), k.sign(msg)));
});

test('wallet keys are on the curve; program-derived addresses never are', () => {
  for (let i = 0; i < 20; i++) {
    const w = S.keypairFromSeed(crypto.randomBytes(32)).pub;
    assert.equal(S.onCurve(w), true);
    const ata = S.ataOf(w, USDC);
    assert.equal(S.onCurve(ata), false);
    assert.deepEqual(S.ataOf(w, USDC), ata, 'derivation is deterministic');
  }
});

test('associated token account: pinned vector', () => {
  // regression vector: a fixed wallet and the USDC mint must keep deriving the same account
  const w = S.keypairFromSeed(Buffer.alloc(32, 7)).pub;
  assert.equal(L.b58enc(w), 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB');
  assert.equal(L.b58enc(S.ataOf(w, USDC)), '7woc3ajaGMMXczFYjxon4aQoHH3j126fMUR9c58eHRsK');
});

test('a transaction message orders accounts the way the runtime requires', () => {
  const payer = S.keypairFromSeed(crypto.randomBytes(32)), other = S.keypairFromSeed(crypto.randomBytes(32));
  const readOnly = crypto.randomBytes(32), writable = crypto.randomBytes(32), program = crypto.randomBytes(32);
  const ix = { program, keys: [{ key: readOnly, w: false, s: false }, { key: other.pub, w: false, s: true }, { key: writable, w: true, s: false }], data: Buffer.from([1, 2, 3]) };
  const blockhash = L.b58enc(crypto.randomBytes(32));
  const { message, signerKeys } = S.compile(payer.pub, [ix], blockhash);
  // header: 2 signatures, 1 read-only signer, 2 read-only non-signers (the account and the program)
  assert.deepEqual([...message.subarray(0, 3)], [2, 1, 2]);
  assert.equal(message[3], 5, 'five accounts');
  const keys = Array.from({ length: 5 }, (_, i) => message.subarray(4 + 32 * i, 36 + 32 * i));
  assert.deepEqual(keys[0], payer.pub, 'the fee payer comes first');
  assert.deepEqual(keys[1], other.pub, 'then signers');
  assert.deepEqual(keys[2], writable, 'then writable accounts');
  assert.deepEqual(signerKeys, [payer.pub, other.pub]);
  assert.deepEqual(message.subarray(164, 196), L.b58dec(blockhash), 'then the recent blockhash');
  assert.deepEqual(message.subarray(-3), Buffer.from([1, 2, 3]), 'instruction data last');
});
