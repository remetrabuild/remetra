const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../backend/lib');

test('base58 round-trips, including leading zero bytes', () => {
  for (const hex of ['00', '0000ff', 'ff', '00010203', 'a'.repeat(64)]) {
    const bytes = Buffer.from(hex, 'hex');
    assert.equal(L.b58dec(L.b58enc(bytes)).toString('hex'), hex);
  }
  assert.throws(() => L.b58dec('0OIl'), /bad base58/);   // characters outside the alphabet
});

test('canonical JSON sorts keys at every level and keeps array order', () => {
  assert.equal(L.canonical({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
  assert.equal(L.canonical({ a: 1, b: 2 }), L.canonical({ b: 2, a: 1 }));
});

test('signed envelopes verify, and any tampering is rejected', () => {
  const kp = L.keypair(), env = L.signed(kp, 'x.test', { a: 1, b: [2, { c: 3 }] });
  assert.equal(L.b58dec(kp.pubkey).length, 32);
  assert.equal(env.payload.action, 'x.test');
  assert.equal(L.verify(env.pubkey, env.payload, env.sig), true);
  assert.equal(L.verify(env.pubkey, { ...env.payload, a: 2 }, env.sig), false, 'changed field');
  assert.equal(L.verify(env.pubkey, { ...env.payload, action: 'y.test' }, env.sig), false, 'changed action');
  assert.equal(L.verify(L.keypair().pubkey, env.payload, env.sig), false, 'different signer');
  assert.equal(L.verify('not-a-key', env.payload, env.sig), false);
});

test('a keypair is reproducible from its seed', () => {
  const a = L.keypair(), b = L.keypair(a.seed);
  assert.equal(a.pubkey, b.pubkey);
  assert.throws(() => L.keypair(L.b58enc(Buffer.alloc(16))), /32 bytes/);
});

test('merkle proofs verify for every leaf of trees of any size', () => {
  for (const n of [1, 2, 3, 5, 8, 13]) {
    const wallets = Array.from({ length: n }, () => L.keypair().pubkey);
    const leaves = wallets.map((w, i) => L.leafHash(7, w, 100 + i)), root = L.merkleRoot(leaves);
    leaves.forEach((leaf, i) => assert.equal(L.merkleVerify(leaf, L.merkleProof(leaves, i), root), true));
    assert.equal(L.merkleVerify(L.leafHash(7, wallets[0], 999), L.merkleProof(leaves, 0), root), false, 'wrong amount');
    assert.equal(L.merkleVerify(L.leafHash(8, wallets[0], 100), L.merkleProof(leaves, 0), root), false, 'wrong epoch');
  }
});

test('a payout leaf takes an EVM address or a 32-byte key, and nothing else', () => {
  assert.equal(L.leafHash(1, '0x' + '11'.repeat(20), 5).length, 32);
  assert.equal(L.leafHash(1, L.b58enc(Buffer.alloc(32, 1)), 5).length, 32);
  assert.throws(() => L.leafHash(1, L.b58enc(Buffer.alloc(31, 1)), 5), /32-byte public key or an EVM address/);
});

test('wallet addresses: recognised, and one owner whatever the letter case', () => {
  const a = '0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF';
  assert.equal(L.isEvm(a), true);
  assert.equal(L.isWallet(a), true);
  assert.equal(L.isWallet('0x1234'), false);
  assert.equal(L.normWallet(a), a.toLowerCase());
  assert.deepEqual(L.leafHash(3, a.toLowerCase(), 9), L.leafHash(3, a.toUpperCase().replace('0X', '0x'), 9), 'the leaf does not depend on letter case');
});

// Fixed vector for EVM addresses: an EVM implementation of the tree must produce this root for the same payouts.
test('payout tree matches the reference vector for EVM addresses', () => {
  const wallets = [1, 2, 3].map((b) => '0x' + Buffer.alloc(20, b).toString('hex'));
  const leaves = [8_500_000, 1_350_000, 150_000].map((amount, i) => L.leafHash(7, wallets[i], amount));
  assert.equal(L.merkleRoot(leaves), '745b1efde5994a895f40ccc04306ed2fe43e22abd4d0d234edac6b3b2139a7fd');
});

// Fixed vector for 32-byte keys.
test('payout tree matches the reference vector for 32-byte keys', () => {
  const wallets = [1, 2, 3].map((b) => L.b58enc(Buffer.alloc(32, b)));
  const leaves = [8_500_000, 1_350_000, 150_000].map((amount, i) => L.leafHash(7, wallets[i], amount));
  assert.equal(L.merkleRoot(leaves), 'a4bc409acbd6caeee1701925d295d5df42fe4c12dc61da471854efe47f3d15f7');
});
