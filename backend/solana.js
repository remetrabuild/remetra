// Solana settlement adapter for the Remetra program (onchain/programs/remetra).
// Dependency-free: legacy transactions, program-derived addresses and JSON-RPC are done here
// with Node built-ins. Amounts are token base units (USDC has 6 decimals = micro-USD).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { b58enc, b58dec, sha256 } = require('./lib');

// ---- keys and addresses ----
const pk = (s) => { const b = Buffer.isBuffer(s) ? s : b58dec(s); if (b.length !== 32) throw new Error('bad public key'); return b; };
const SYSTEM = Buffer.alloc(32);
const TOKEN = pk('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA = pk('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const LOADER = pk('BPFLoaderUpgradeab1e11111111111111111111111');

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
function keypairFromSeed(seed) {
  const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
  const pub = Buffer.from(crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32));
  return { seed, pub, address: b58enc(pub), sign: (msg) => crypto.sign(null, msg, priv) };
}
// Solana CLI key files are a JSON array of 64 bytes: seed followed by public key.
const loadKeyfile = (file) => keypairFromSeed(Buffer.from(JSON.parse(fs.readFileSync(file, 'utf8'))).subarray(0, 32));
function loadOrCreateKeyfile(file) {
  if (!fs.existsSync(file)) { const k = keypairFromSeed(crypto.randomBytes(32)); fs.writeFileSync(file, JSON.stringify([...k.seed, ...k.pub]), { mode: 0o600 }); }
  return loadKeyfile(file);
}

// ed25519 point check, needed because a program-derived address must NOT be a valid public key
const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
function powmod(b, e) { let r = 1n; b %= P; while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; }
function onCurve(bytes) {
  const le = Buffer.from(bytes); le[31] &= 0x7f;
  const y = BigInt('0x' + Buffer.from(le).reverse().toString('hex'));
  if (y >= P) return false;
  const y2 = y * y % P, u = (y2 - 1n + P) % P, v = (D * y2 + 1n) % P;
  const v3 = v * v % P * v % P, v7 = v3 * v3 % P * v % P;
  const x = u * v3 % P * powmod(u * v7 % P, (P - 5n) / 8n) % P;
  const vx2 = v * x % P * x % P;
  return vx2 === u || vx2 === (P - u) % P;
}
function findPda(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(Buffer.concat([...seeds, Buffer.from([bump]), programId, Buffer.from('ProgramDerivedAddress')]));
    if (!onCurve(h)) return h;
  }
  throw new Error('no program address found');
}
const ataOf = (wallet, mint) => findPda([wallet, TOKEN, mint], ATA);

// ---- encoding ----
const u8 = (n) => Buffer.from([n]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
function shortvec(n) { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); break; } } return Buffer.from(out); }
const disc = (name) => sha256('global:' + name).subarray(0, 8);
const meta = (key, w = false, s = false) => ({ key, w, s });

// Legacy transaction. Account order: fee payer, other signers, then non-signers; writable before read-only.
function compile(payerPub, ixs, blockhash) {
  const map = new Map();
  const add = (key, w, s) => { const id = key.toString('hex'), m = map.get(id) || { key, w: false, s: false }; m.w ||= w; m.s ||= s; map.set(id, m); };
  add(payerPub, true, true);
  for (const ix of ixs) { for (const k of ix.keys) add(k.key, k.w, k.s); add(ix.program, false, false); }
  const rank = (m) => (m.key.equals(payerPub) ? 0 : m.s ? (m.w ? 1 : 2) : (m.w ? 3 : 4));
  const metas = [...map.values()].sort((a, b) => rank(a) - rank(b));
  const index = new Map(metas.map((m, i) => [m.key.toString('hex'), i]));
  const nSig = metas.filter((m) => m.s).length;
  const header = Buffer.from([nSig, metas.filter((m) => m.s && !m.w).length, metas.filter((m) => !m.s && !m.w).length]);
  const body = ixs.map((ix) => Buffer.concat([u8(index.get(ix.program.toString('hex'))), shortvec(ix.keys.length),
    Buffer.from(ix.keys.map((k) => index.get(k.key.toString('hex')))), shortvec(ix.data.length), ix.data]));
  const message = Buffer.concat([header, shortvec(metas.length), ...metas.map((m) => m.key), b58dec(blockhash), shortvec(ixs.length), ...body]);
  return { message, signerKeys: metas.slice(0, nSig).map((m) => m.key) };
}
function buildTx(payer, ixs, blockhash, signers) {
  const { message, signerKeys } = compile(payer.pub, ixs, blockhash);
  const all = [payer, ...signers];
  const sigs = signerKeys.map((key) => { const m = { key };
    const k = all.find((s) => s.pub.equals(m.key));
    if (!k) throw new Error('missing signer ' + b58enc(m.key));
    return k.sign(message);
  });
  return { wire: Buffer.concat([shortvec(sigs.length), ...sigs, message]), signature: b58enc(sigs[0]) };
}

// ---- RPC ----
function rpcClient(url) {
  let id = 0;
  const call = async (method, params = []) => {
    let res;
    try { res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(20000) }); }
    catch (e) { throw Object.assign(new Error(`Solana RPC unreachable at ${url}`), { status: 502, cause: e }); }
    const out = await res.json();
    if (out.error) {
      const logs = out.error.data?.logs || [];
      const code = (logs.join('\n').match(/Error Code: (\w+)/) || [])[1];
      throw Object.assign(new Error(code ? `program rejected the transaction: ${code}` : `Solana RPC ${method}: ${out.error.message}`), { status: 502, code, logs });
    }
    return out.result;
  };
  const account = async (key) => { const r = await call('getAccountInfo', [b58enc(key), { encoding: 'base64', commitment: 'confirmed' }]); return r.value && { ...r.value, data: Buffer.from(r.value.data[0], 'base64') }; };
  const accounts = async (keys) => keys.length ? (await call('getMultipleAccounts', [keys.map((k) => b58enc(k)), { encoding: 'base64', commitment: 'confirmed' }])).value.map((v) => v && { ...v, data: Buffer.from(v.data[0], 'base64') }) : [];
  async function send(payer, ixs, signers = []) {
    const { value: { blockhash } } = await call('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    const tx = buildTx(payer, ixs, blockhash, signers);
    if (tx.wire.length > 1232) throw new Error(`transaction too large (${tx.wire.length} bytes)`);
    const sig = await call('sendTransaction', [tx.wire.toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    // wait past the blockhash's lifetime (about a minute): after that an unseen transaction can never land,
    // so reporting failure is safe and a payment cannot be made twice
    for (let i = 0; i < 300; i++) {
      const st = (await call('getSignatureStatuses', [[sig]])).value[0];
      if (st?.err) throw Object.assign(new Error('transaction failed: ' + JSON.stringify(st.err)), { status: 502 });
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw Object.assign(new Error('transaction was not confirmed in time: ' + sig), { status: 504 });
  }
  const blockhash = async () => (await call('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  return { call, account, accounts, send, blockhash };
}

// ---- instructions ----
function program(programId, mint) {
  const config = findPda([Buffer.from('config')], programId), pool = findPda([Buffer.from('pool')], programId);
  const vault = (owner, appId) => findPda([Buffer.from('app'), owner, appId], programId);
  const epoch = (n) => findPda([Buffer.from('epoch'), u64(n)], programId);
  const receipt = (n, wallet) => findPda([Buffer.from('claim'), u64(n), wallet], programId);
  const ix = (name, keys, ...data) => ({ program: programId, keys, data: Buffer.concat([disc(name), ...data]) });
  return {
    config, pool, vault, epoch, receipt,
    initialize: (admin, settler) => ix('initialize', [meta(admin, true, true), meta(config, true), meta(mint), meta(pool, true), meta(programId), meta(findPda([programId], LOADER)), meta(TOKEN), meta(SYSTEM)], settler),
    deposit: (depositor, owner, appId, source, amount) => ix('deposit', [meta(depositor, true, true), meta(owner), meta(config), meta(vault(owner, appId), true), meta(source, true), meta(pool, true), meta(TOKEN), meta(SYSTEM)], appId, u64(amount)),
    postRoot: (payer, settler, n, root, total) => ix('post_root', [meta(payer, true, true), meta(settler, false, true), meta(config, true), meta(epoch(n), true), meta(SYSTEM)], u64(n), root, u64(total)),
    charge: (settler, n, owner, appId, amount) => ix('charge', [meta(settler, false, true), meta(config), meta(epoch(n), true), meta(vault(owner, appId), true)], u64(n), appId, u64(amount)),
    claim: (payer, wallet, n, amount, proof) => ix('claim', [meta(payer, true, true), meta(wallet), meta(config), meta(epoch(n), true), meta(receipt(n, wallet), true), meta(pool, true), meta(ataOf(wallet, mint), true), meta(TOKEN), meta(SYSTEM)],
      u64(n), u64(amount), u32(proof.length), ...proof.map((p) => Buffer.concat([Buffer.from(p.hash, 'hex'), u8(p.left ? 1 : 0)]))),
  };
}
const token = {
  createAccount: (payer, account, lamports, space, owner) => ({ program: SYSTEM, keys: [meta(payer, true, true), meta(account, true, true)], data: Buffer.concat([u32(0), u64(lamports), u64(space), owner]) }),
  initMint: (mint, authority, decimals) => ({ program: TOKEN, keys: [meta(mint, true)], data: Buffer.concat([u8(20), u8(decimals), authority, u8(0)]) }),
  transfer: (from, to, lamports) => ({ program: SYSTEM, keys: [meta(from, true, true), meta(to, true)], data: Buffer.concat([u32(2), u64(lamports)]) }),
  mintTo: (mint, dest, authority, amount) => ({ program: TOKEN, keys: [meta(mint, true), meta(dest, true), meta(authority, false, true)], data: Buffer.concat([u8(7), u64(amount)]) }),
  createAta: (payer, wallet, mint) => ({ program: ATA, keys: [meta(payer, true, true), meta(ataOf(wallet, mint), true), meta(wallet), meta(mint), meta(SYSTEM), meta(TOKEN)], data: u8(1) }),   // 1 = create if missing
};
const decode = {
  config: (d) => ({ admin: d.subarray(8, 40), settler: d.subarray(40, 72), mint: d.subarray(72, 104), lastEpoch: Number(d.readBigUInt64LE(104)) }),
  vault: (d) => ({ owner: d.subarray(8, 40), balance: Number(d.readBigUInt64LE(48)), lastChargedEpoch: Number(d.readBigUInt64LE(56)) }),
  epoch: (d) => ({ epoch: Number(d.readBigUInt64LE(8)), root: d.subarray(16, 48).toString('hex'), total: Number(d.readBigUInt64LE(48)), funded: Number(d.readBigUInt64LE(56)), claimed: Number(d.readBigUInt64LE(64)) }),
};

// ---- the adapter core.js talks to ----
const CHARGES_PER_TX = 8;
function adapter({ rpc: url, programId, mint, key, faucet = false, label = 'solana' }) {
  const rpc = rpcClient(url), pid = pk(programId), mintKey = pk(mint), prog = program(pid, mintKey);
  const appBytes = (id) => { const b = Buffer.from(id, 'hex'); if (b.length !== 8) throw new Error('bad app id'); return b; };
  const ref = (sig) => 'solana:' + sig;

  // Post the root and charge each vault. Safe to call again after a crash: it skips what is already on chain.
  async function postRoot(epoch, rootHex, total, charges = []) {
    let sig = null, ixs = [];
    const existing = await rpc.account(prog.epoch(epoch));
    if (existing) { if (decode.epoch(existing.data).root !== rootHex) throw Object.assign(new Error(`epoch ${epoch} is already on chain with a different root`), { status: 500 }); }
    else ixs.push(prog.postRoot(key.pub, key.pub, epoch, Buffer.from(rootHex, 'hex'), total));
    const vaults = await rpc.accounts(charges.map((c) => prog.vault(pk(c.owner), appBytes(c.appId))));
    const todo = charges.filter((c, i) => { if (!vaults[i]) throw Object.assign(new Error(`app ${c.appId} has no vault on chain`), { status: 500 }); return decode.vault(vaults[i].data).lastChargedEpoch < epoch; });
    for (const c of todo) {
      ixs.push(prog.charge(key.pub, epoch, pk(c.owner), appBytes(c.appId), c.amount));
      if (ixs.length >= CHARGES_PER_TX) { const s = await rpc.send(key, ixs); sig ||= s; ixs = []; }
    }
    if (ixs.length) { const s = await rpc.send(key, ixs); sig ||= s; }
    return sig ? ref(sig) : 'solana:epoch:' + b58enc(prog.epoch(epoch));
  }

  async function pay(epoch, wallet, amount, destination, proof) {
    const w = pk(wallet);
    if (await rpc.account(prog.receipt(epoch, w))) return 'solana:receipt:' + b58enc(prog.receipt(epoch, w));   // already paid on chain
    return ref(await rpc.send(key, [token.createAta(key.pub, w, mintKey), prog.claim(key.pub, w, epoch, amount, proof)]));
  }

  // Test networks only: mints test tokens and deposits them into the owner's vault.
  async function deposit(owner, appId, amount) {
    if (!faucet) throw Object.assign(new Error('deposits are made from the owner\'s wallet on this network'), { status: 501 });
    const mine = ataOf(key.pub, mintKey);
    return ref(await rpc.send(key, [token.createAta(key.pub, key.pub, mintKey), token.mintTo(mintKey, mine, key.pub, amount), prog.deposit(key.pub, pk(owner), appBytes(appId), mine, amount)]));
  }

  // Real networks: the owner deposits from their own wallet. This builds the unsigned transaction
  // message (owner pays the fee and signs); the wallet app signs and sends it.
  async function depositMessage(owner, appId, amount) {
    const o = pk(owner);
    return compile(o, [prog.deposit(o, o, appBytes(appId), ataOf(o, mintKey), amount)], await rpc.blockhash()).message;   // raw message bytes
  }

  const read = {
    config: async () => { const a = await rpc.account(prog.config); return a && decode.config(a.data); },
    epoch: async (n) => { const a = await rpc.account(prog.epoch(n)); return a && decode.epoch(a.data); },
    vault: async (owner, appId) => { const a = await rpc.account(prog.vault(pk(owner), appBytes(appId))); return a && decode.vault(a.data); },
    tokens: async (wallet) => { const a = await rpc.account(ataOf(pk(wallet), mintKey)); return a ? Number(a.data.readBigUInt64LE(64)) : 0; },
  };
  return { name: label, async: true, rpcUrl: url, postRoot, pay, deposit: faucet ? deposit : undefined, depositMessage, read, address: key.address };
}

// backend/data/solana.json is written by scripts/chain-setup.js
function fromConfig(file) {
  // on a host, the settings can come from the REMETRA_SOLANA_CONFIG secret (the same JSON as the file) instead of disk
  const c = process.env.REMETRA_SOLANA_CONFIG ? JSON.parse(process.env.REMETRA_SOLANA_CONFIG) : JSON.parse(fs.readFileSync(file, 'utf8'));
  if (process.env.REMETRA_FAUCET === '0') c.faucet = false;
  const make = c.kind === 'direct' ? require('./solana-direct').adapter : adapter;   // direct = no custom program
  // on a host, the key can come from the REMETRA_SOLANA_KEY secret (same JSON array as the key file) instead of disk
  const key = process.env.REMETRA_SOLANA_KEY ? keypairFromSeed(Buffer.from(JSON.parse(process.env.REMETRA_SOLANA_KEY)).subarray(0, 32)) : loadKeyfile(path.resolve(path.dirname(file), c.keyfile));
  return make({ ...c, key });
}

module.exports = { adapter, fromConfig, rpcClient, compile, program, token, decode, keypairFromSeed, loadKeyfile, loadOrCreateKeyfile, findPda, ataOf, onCurve, pk, TOKEN };
