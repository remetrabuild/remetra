// HTTP API. Reads are public. Every write is a signed envelope:
//   { payload: { action, ts, nonce, ...fields }, pubkey, sig }
// where sig is an ed25519 signature (base58) over "REMETRA:" + canonical JSON of payload.
const path = require('path');
const fs = require('fs');
const L = require('./lib');
const { create, ECOS, NAME, INSTRUMENTS } = require('./core');
const verify = require('./verify');
// Zero-knowledge receipt checks (zk/). Without them, receipts that carry a proof are refused and
// REMETRA_REQUIRE_ZK cannot be met, so nothing unproven is ever marked as proved.
let zk;
try { zk = require('../zk'); } catch {
  zk = {
    canVerify: () => false,
    async checkReceipt(p, required) {
      for (const i of Array.isArray(p.items) ? p.items : []) {
        if (!i || typeof i !== 'object') continue;
        delete i.proved;
        if (i.zk !== undefined || (required && i.calls > 0)) throw Object.assign(new Error('this server cannot verify zero-knowledge receipts'), { status: 400 });
      }
      return 0;
    },
  };
}

const DATA = path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });
// REMETRA_CHAIN=solana settles through the on-chain program described in backend/data/solana.json
// (written by scripts/chain-setup.js). Anything else uses the local test ledger.
// REMETRA_CHAIN=mainnet is the live network (solana-mainnet.json): real USDC, its own database,
// and the dev endpoints cannot be switched on.
const MODE = process.env.REMETRA_CHAIN;
const LIVE = MODE === 'mainnet';
const chain = MODE === 'mainnet' ? require('./solana').fromConfig(path.join(DATA, 'solana-mainnet.json'))
  : MODE === 'solana' ? require('./solana').fromConfig(path.join(DATA, 'solana.json')) : require('./chain').local;
const DB_NAME = MODE === 'mainnet' ? 'remetra-mainnet.db' : 'remetra.db';
const core = create(process.env.REMETRA_DB || path.join(DATA, DB_NAME), chain);
const DEV = process.env.REMETRA_DEV === '1' && !LIVE;
const EPOCH_SECONDS = Number(process.env.EPOCH_SECONDS || 86400);
const MAX_BODY = 1024 * 1024, SKEW = 300;   // receipts carry a proof per component
// REMETRA_REQUIRE_ZK=1: refuse usage that does not come with a valid zero-knowledge proof
const REQUIRE_ZK = process.env.REMETRA_REQUIRE_ZK === '1';

// REMETRA_VERIFY_OWNERSHIP=1: a package can only be registered by a wallet its publisher has named (see verify.js)
const VERIFY_OWNERSHIP = process.env.REMETRA_VERIFY_OWNERSHIP === '1';
// REMETRA_ALERT_WEBHOOK: where problems are reported (Slack, Discord, or a Telegram bot sendMessage address with chat_id)
const ALERT_WEBHOOK = process.env.REMETRA_ALERT_WEBHOOK || '';
// REMETRA_ADMIN_TOKEN: bearer token for downloading a database backup; the endpoint does not exist without it
const ADMIN_TOKEN = process.env.REMETRA_ADMIN_TOKEN || '';
const DB_FILE = process.env.REMETRA_DB || path.join(DATA, DB_NAME);
const BACKUPS = path.join(DB_FILE === ':memory:' ? DATA : path.dirname(DB_FILE), 'backups');   // beside the database
const nowSec = () => Math.floor(Date.now() / 1000);

// ---- operations: background jobs, alerts, health, backups ----
const ops = { errors: {}, issues: [], checkedAt: 0, lastBackup: null, numbers: {} };
const alerted = new Map();
function alert(text) {
  console.error('ALERT:', text);
  if (!ALERT_WEBHOOK || Date.now() - (alerted.get(text) || 0) < 30 * 60000) return;   // the same alert at most every 30 minutes
  alerted.set(text, Date.now());
  fetch(ALERT_WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Remetra: ' + text, content: 'Remetra: ' + text }), signal: AbortSignal.timeout(8000) }).catch(() => {});
}
// record a job's outcome: a failure is kept (and alerted) until the job next succeeds
function outcome(job, err) {
  if (err) { ops.errors[job] = { message: err.message, at: nowSec() }; alert(`${job} failed: ${err.message}`); } else delete ops.errors[job];
}
// Payouts are sent to creators automatically once their epoch's root is published. REMETRA_AUTOPAY=0
// turns that off (creators then claim by hand); REMETRA_AUTOPAY_MIN is the smallest payout sent
// automatically, in micro-dollars, so dust never costs more in fees than it is worth.
const AUTOPAY = process.env.REMETRA_AUTOPAY !== '0', AUTOPAY_MIN = Number(process.env.REMETRA_AUTOPAY_MIN || 10000);
function autopay() {
  if (!AUTOPAY) return Promise.resolve();
  return core.payAll(AUTOPAY_MIN).then(({ paid, failed }) => {
    if (paid.length) console.log('paid', paid.length, 'payout(s) automatically, total', paid.reduce((t, p) => t + p.amount, 0));
    outcome('automatic payouts', failed.length ? new Error(`${failed.length} payout(s) could not be sent: ${failed[0].error}`) : null);
  }, (e) => outcome('automatic payouts', e));
}
const anchor = () => core.anchor().then((r) => { outcome('publishing payout roots'); autopay(); return r; }, (e) => { outcome('publishing payout roots', e); return []; });
function settleIfDue() {
  try { const r = core.tick(EPOCH_SECONDS); outcome('settlement'); if (r) { console.log('settled epoch', r.epoch, 'total', r.total); anchor(); } }
  catch (e) { outcome('settlement', e); }
}
const scan = () => core.scanDeposits().then(() => outcome('deposit pickup'), (e) => outcome('deposit pickup', e));

function backupNow() {
  if (DB_FILE === ':memory:') return null;
  fs.mkdirSync(BACKUPS, { recursive: true });
  const file = path.join(BACKUPS, 'remetra-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 13) + '.db');   // remetra-YYYYMMDDTHHMM.db
  if (!fs.existsSync(file)) core.backup(file);
  for (const old of fs.readdirSync(BACKUPS).filter((f) => /^remetra-\d{8}T\d{4}\.db$/.test(f)).sort().slice(0, -14)) fs.unlinkSync(path.join(BACKUPS, old));   // keep the newest 14
  ops.lastBackup = nowSec();
  return file;
}
function backupIfDue() {
  try {
    if (DB_FILE === ':memory:') return;
    const newest = fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS).filter((f) => /^remetra-.*\.db$/.test(f)).map((f) => fs.statSync(path.join(BACKUPS, f)).mtimeMs).sort().pop() : 0;
    if (newest) ops.lastBackup = Math.floor(newest / 1000);
    if (!newest || Date.now() - newest > 24 * 3600 * 1000) backupNow();
    outcome('backup');
  } catch (e) { outcome('backup', e); }
}

// Everything that should be true of a healthy system, checked against the chain. GET /api/status reports it.
async function checkHealth() {
  const issues = Object.entries(ops.errors).map(([job, e]) => `${job} is failing: ${e.message}`);
  const numbers = { liabilities: core.liabilities() };
  const pend = core.pendingAnchors();
  if (pend.c && pend.oldest < nowSec() - 900) issues.push(`${pend.c} payout root(s) have not been published for over 15 minutes`);
  const stuck = core.stuckClaims();
  if (stuck) issues.push(`${stuck} payout(s) were reserved but never confirmed; they need checking by hand`);
  if (DB_FILE !== ':memory:' && (!ops.lastBackup || nowSec() - ops.lastBackup > 26 * 3600)) issues.push('no database backup in the last 26 hours');
  const read = core.chain.read;
  if (read && read.treasury) {
    try {
      numbers.treasury = await read.treasury();
      if (numbers.treasury < numbers.liabilities) issues.push(`the treasury holds ${(numbers.treasury / 1e6).toFixed(2)} USDC but owes ${(numbers.liabilities / 1e6).toFixed(2)}`);
      numbers.feeWalletSol = (await read.sol()) / 1e9;
      if (numbers.feeWalletSol < 0.01) issues.push(`the fee wallet is low: ${numbers.feeWalletSol.toFixed(4)} SOL left`);
    } catch (e) { issues.push('the network could not be reached: ' + e.message); }
  }
  issues.forEach(alert);
  Object.assign(ops, { issues, numbers, checkedAt: nowSec() });
  return ops;
}

setInterval(settleIfDue, Math.min(60, EPOCH_SECONDS) * 1000).unref();
setInterval(scan, Number(process.env.DEPOSIT_SCAN_SECONDS || 60) * 1000).unref();   // deposits are credited even if the depositor's page is closed
setInterval(backupIfDue, 3600 * 1000).unref();
setInterval(autopay, 600 * 1000).unref();   // retry anything that could not be sent
setInterval(() => { checkHealth().catch(() => {}); }, 300 * 1000).unref();
settleIfDue();
anchor();        // finish anything a previous run left unpublished
backupIfDue();

// Per-address rate limit: a fixed window per minute, stricter for writes. Enough to blunt abuse of a small public API.
const LIMITS = { GET: Number(process.env.RATE_READS || 240), POST: Number(process.env.RATE_WRITES || 40) };
const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
function limited(req) {
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (DEV && /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip) && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip']) return false;   // local seeding and tests
  const k = ip + ' ' + (req.method === 'GET' ? 'GET' : 'POST'), n = (hits.get(k) || 0) + 1;
  hits.set(k, n);
  return n > LIMITS[req.method === 'GET' ? 'GET' : 'POST'];
}

function send(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}
// Who controls this package? Returns how ownership was confirmed, or null. With enforcement on, an unconfirmed registration is refused.
async function ownershipOf(p, wallet) {
  const instrument = !!p && INSTRUMENTS.includes(p.eco);
  if (!VERIFY_OWNERSHIP || !p || typeof p.name !== 'string' || p.name.length > 100 || !ECOS.includes(p.eco) || (instrument ? !L.isPubkey(p.name) : !NAME.test(p.name))) return null;   // core reports bad fields
  const fail = (status, message) => Object.assign(new Error(message), { status });
  let r;
  // an instrument's owner is read from its own network, so it can only be checked where the ledger settles
  const rpc = p.eco === 'Solana' ? core.chain.rpcUrl : undefined;
  try { r = await verify.ownership(p.eco, p.name, wallet, rpc); }
  catch { throw fail(502, instrument ? 'could not reach the network to check who owns that contract; try again shortly' : 'could not reach the package registry to check ownership; try again shortly'); }
  if (r.verified) return r.method;
  if (r.offline) throw fail(501, `${p.eco} instruments cannot be listed on this network`);
  if (!r.exists) throw fail(404, instrument ? `no ${p.eco === 'Solana' ? 'program' : 'contract'} was found at ${p.name} on ${p.eco}` : `${p.name} was not found on ${p.eco}`);
  throw fail(403, `ownership of ${p.name} is not confirmed for this wallet. To confirm it, ${verify.HOWTO[p.eco]}.`);
}

function authed(body, action) {
  const { payload, pubkey, sig } = body || {};
  const bad = (m, s = 401) => Object.assign(new Error(m), { status: s });
  if (!payload || typeof payload !== 'object' || typeof pubkey !== 'string' || typeof sig !== 'string') throw bad('signed envelope required', 400);
  if (payload.action !== action) throw bad('signature is for a different action');
  if (!Number.isSafeInteger(payload.ts) || Math.abs(Date.now() / 1000 - payload.ts) > SKEW) throw bad('request expired; check your clock');
  if (!L.verify(pubkey, payload, sig)) throw bad('invalid signature');
  const who = L.normWallet(pubkey);
  core.useNonce(who, payload.nonce, payload.ts);
  return { p: payload, pubkey: who, sig };
}

async function handle(req, res, url) {
  const parts = url.pathname.replace(/\/+$/, '').split('/').slice(2).map(decodeURIComponent);   // after /api
  const route = req.method + ' ' + parts.join('/');
  if (limited(req)) return send(res, 429, { error: 'too many requests; slow down and try again in a minute' });
  try {
    if (route === 'GET health') return send(res, 200, { ok: true, dev: DEV, epochSeconds: EPOCH_SECONDS, autoPay: AUTOPAY, zk: { verifies: zk.canVerify(), required: REQUIRE_ZK }, ownershipRequired: VERIFY_OWNERSHIP, ...core.status() });
    if (route === 'GET status') {   // deep check, for uptime monitors: 200 when healthy, 503 with the reasons when not
      const o = nowSec() - ops.checkedAt > 30 ? await checkHealth() : ops;
      return send(res, o.issues.length ? 503 : 200, { ok: !o.issues.length, issues: o.issues, checkedAt: o.checkedAt, lastBackup: o.lastBackup, ...o.numbers });
    }
    if (route === 'GET admin/backup') {   // a fresh copy of the ledger, for off-site backups
      const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!ADMIN_TOKEN || given.length !== ADMIN_TOKEN.length || !require('crypto').timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_TOKEN))) return send(res, 404, { error: 'not found' });
      if (DB_FILE === ':memory:') return send(res, 404, { error: 'not found' });
      fs.mkdirSync(BACKUPS, { recursive: true });
      const file = core.backup(path.join(BACKUPS, 'download-' + Date.now() + '.db'));   // always a fresh copy, removed once sent
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="remetra-' + new Date().toISOString().slice(0, 10) + '.db"', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'no-store' });
      return fs.createReadStream(file).on('close', () => fs.unlink(file, () => {})).pipe(res);
    }
    if (route === 'GET components') return send(res, 200, { components: core.listComponents() });
    if (route === 'GET epochs') return send(res, 200, { epochs: core.listEpochs() });
    if (req.method === 'GET' && parts[0] === 'apps' && parts.length === 1) {
      const owner = L.normWallet(url.searchParams.get('owner'));
      if (!L.isWallet(owner)) return send(res, 400, { error: 'owner wallet required' });
      return send(res, 200, { apps: core.listApps(owner).map(({ meterKey, ...a }) => a) });
    }
    if (req.method === 'GET' && parts[0] === 'apps' && parts.length === 2) {   // used by the SDK to resume its sequence
      const a = core.getApp(parts[1]);
      return a ? send(res, 200, { id: a.id, name: a.name, lastSeq: a.lastSeq, manifestHash: a.manifestHash }) : send(res, 404, { error: 'app not found' });
    }
    if (req.method === 'GET' && parts[0] === 'creators' && parts.length === 3 && L.isWallet(parts[1])) {
      const who = L.normWallet(parts[1]);
      if (parts[2] === 'summary') return send(res, 200, core.creatorSummary(who));
      if (parts[2] === 'payouts') return send(res, 200, { payouts: core.payoutsFor(who) });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (route === 'POST manifests/scan') return send(res, 200, core.scanManifest(body));
      if (route === 'POST vault/deposit-tx') return send(res, 200, await core.depositTx(body));
      if (route === 'POST vault/sync') return send(res, 200, { vault: (await core.syncVault(body.appId)).vault });
      if (route === 'POST components') { const a = authed(body, 'component.register'); const by = await ownershipOf(a.p, a.pubkey); return send(res, 200, { component: core.registerComponent(a.pubkey, a.p, by) }); }
      if (route === 'POST apps') { const a = authed(body, 'app.register'); const { meterKey, ...app } = core.registerApp(a.pubkey, a.p); return send(res, 200, { app }); }
      if (route === 'POST vault/deposit') { const a = authed(body, 'vault.deposit'); return send(res, 200, { vault: (await core.deposit(a.pubkey, a.p)).vault }); }
      if (route === 'POST vault/withdraw') { const a = authed(body, 'vault.withdraw'); return send(res, 200, await core.withdraw(a.pubkey, a.p)); }
      if (route === 'POST receipts') { const a = authed(body, 'receipt.submit'); await zk.checkReceipt(a.p, REQUIRE_ZK); return send(res, 200, core.ingestReceipt(a.pubkey, a.p, a.sig)); }
      if (route === 'POST gate') { const a = authed(body, 'gate.check'); return send(res, 200, core.gateCheck(a.pubkey, a.p)); }
      if (route === 'POST claims') { const a = authed(body, 'payout.claim'); return send(res, 200, await core.claim(a.pubkey, a.p)); }
      if (route === 'POST dev/settle') { if (!DEV) return send(res, 403, { error: 'dev mode is off' }); const settled = core.settle(); if (settled) { const done = await core.anchor(); settled.rootRef = done.find((d) => d.epoch === settled.epoch)?.rootRef || settled.rootRef; } return send(res, 200, { settled }); }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'internal error' });
  }
}

module.exports = { handle, core, checkHealth };
