// Shared primitives: base58, canonical JSON, signed envelopes (wallet and ed25519), Merkle trees.
const crypto = require('crypto');

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58enc(buf) {
  buf = Buffer.from(buf);
  let n = buf.length ? BigInt('0x' + buf.toString('hex')) : 0n, s = '';
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b === 0) s = '1' + s; else break; }
  return s;
}
function b58dec(str) {
  if (typeof str !== 'string' || !str.length || str.length > 128) throw new Error('bad base58');
  let n = 0n;
  for (const ch of str) { const i = A.indexOf(ch); if (i < 0) throw new Error('bad base58'); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let z = 0; for (const ch of str) { if (ch === '1') z++; else break; }
  return Buffer.concat([Buffer.alloc(z), body]);
}

// Deterministic JSON: object keys sorted, so signer and verifier hash identical bytes.
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const sha256hex = (data) => sha256(data).toString('hex');
const message = (payload) => Buffer.from('REMETRA:' + canonical(payload), 'utf8');

const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
function isPubkey(s) { try { return b58dec(s).length === 32; } catch { return false; } }
// A wallet is either an ed25519 public key (base58) or an EVM address (0x + 40 hex). EVM addresses
// are always handled in lower case, so one wallet is never two different owners.
const isEvm = (s) => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);
const isWallet = (s) => isEvm(s) || isPubkey(s);
const normWallet = (s) => (isEvm(s) ? s.toLowerCase() : s);
function verify(pubkeyB58, payload, sigB58) {
  // an EVM wallet signs the same message with personal_sign; the signature recovers to its address
  if (isEvm(pubkeyB58)) { try { return require('./evm').verifyMessage(pubkeyB58, message(payload), sigB58); } catch { return false; } }
  try {
    const pub = b58dec(pubkeyB58), sig = b58dec(sigB58);
    if (pub.length !== 32 || sig.length !== 64) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI, pub]), format: 'der', type: 'spki' });
    return crypto.verify(null, message(payload), key, sig);
  } catch { return false; }
}
// A key is a 32-byte seed, base58 encoded. Used by the SDK, the demo script and tests.
function keypair(seedB58) {
  const seed = seedB58 ? b58dec(seedB58) : crypto.randomBytes(32);
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { seed: b58enc(seed), pubkey: b58enc(pub), sign: (payload) => b58enc(crypto.sign(null, message(payload), priv)) };
}
function signed(kp, action, data = {}) {
  const payload = { ...data, action, ts: Math.floor(Date.now() / 1000), nonce: crypto.randomBytes(12).toString('hex') };
  return { payload, pubkey: kp.pubkey, sig: kp.sign(payload) };
}

// Merkle tree over payout leaves. Odd nodes are paired with themselves.
// Binary leaf:
// sha256("remetra-payout" || epoch u64 LE || wallet bytes || amount u64 LE)
// The wallet is 32 bytes for a Solana (ed25519) key. A 20-byte EVM address is accepted too, so the
// same tree can be checked on an EVM chain.
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
function leafHash(epoch, wallet, amountMicro) {
  const key = isEvm(wallet) ? Buffer.from(wallet.slice(2), 'hex') : b58dec(wallet);
  if (key.length !== 32 && key.length !== 20) throw new Error('wallet must be a 32-byte public key or an EVM address');
  return sha256(Buffer.concat([Buffer.from('remetra-payout'), u64le(epoch), key, u64le(amountMicro)]));
}
function merkleLevels(leaves) {
  const levels = [leaves.length ? leaves : [sha256('remetra-empty')]];
  while (levels[levels.length - 1].length > 1) {
    const cur = levels[levels.length - 1], next = [];
    for (let i = 0; i < cur.length; i += 2) next.push(sha256(Buffer.concat([cur[i], cur[i + 1] || cur[i]])));
    levels.push(next);
  }
  return levels;
}
const merkleRoot = (leaves) => merkleLevels(leaves).at(-1)[0].toString('hex');
function merkleProof(leaves, index) {
  const levels = merkleLevels(leaves), proof = [];
  for (let l = 0; l < levels.length - 1; l++) {
    const cur = levels[l], sib = index ^ 1;
    proof.push({ hash: (cur[sib] || cur[index]).toString('hex'), left: sib < index });
    index >>= 1;
  }
  return proof;
}
function merkleVerify(leaf, proof, rootHex) {
  let h = leaf;
  for (const p of proof) { const s = Buffer.from(p.hash, 'hex'); h = sha256(p.left ? Buffer.concat([s, h]) : Buffer.concat([h, s])); }
  return h.toString('hex') === rootHex;
}

module.exports = { b58enc, b58dec, canonical, sha256, sha256hex, message, verify, isPubkey, isEvm, isWallet, normWallet, keypair, signed, leafHash, merkleRoot, merkleProof, merkleVerify };
