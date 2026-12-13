// Remetra core: registry, apps and manifests, metering receipts, epoch settlement, claims.
// All money is integer micro-USD (6 decimals). All authorisation is done by the caller (api.js)
// verifying an ed25519 signature; functions here receive the verified public key.
const { DatabaseSync } = require('node:sqlite');
const L = require('./lib');
const chains = require('./chain');

const MAX_DEPTH = 3;
// A financial instrument (a strategy, vault or feed) is listed by its on-chain address:
// 'Solana' is a program on Solana, 'Elysium' a contract on Elysium.
const INSTRUMENTS = ['Solana', 'Elysium'];
const ECOS = ['npm', 'PyPI', 'crates.io', ...INSTRUMENTS];
const INSTRUMENT = 'Elysium';   // kept for callers that name the EVM kind
const isAddress = { Solana: (s) => L.isPubkey(s), Elysium: (s) => L.isEvm(s) };
// Names are case-sensitive for packages, but a contract address is one thing however it is written.
const cname = (s) => (L.isEvm(s) ? s.toLowerCase() : s);
const MODELS = ['calls', 'hours', 'rev'];
const DESTS = ['local', 'elysium', 'solana'];   // the networks a ledger can settle on; each ledger pays out on its own
const NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const DAY = 86400;
const PENDING = 'pending';

function fail(status, msg) { const e = new Error(msg); e.status = status; return e; }
const isInt = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const now = () => Math.floor(Date.now() / 1000);

function create(file = ':memory:', chain = chains.local) {
  // the one network this ledger settles and pays out on
  const HOME = chain.evm ? 'elysium' : chain.async ? 'solana' : 'local';
  const INSTRUMENT_HERE = HOME === 'elysium' ? 'Elysium' : 'Solana';   // the kind of instrument this network lists
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS components (name TEXT PRIMARY KEY, eco TEXT NOT NULL, creator TEXT NOT NULL, model TEXT NOT NULL,
      rate INTEGER NOT NULL, upstream_bps INTEGER NOT NULL, deps TEXT NOT NULL, chain TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS apps (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, meter_key TEXT NOT NULL,
      manifest TEXT NOT NULL, manifest_hash TEXT NOT NULL, vault INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, app_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL,
      items TEXT NOT NULL, revenue INTEGER NOT NULL, sig TEXT NOT NULL, epoch INTEGER, proved INTEGER NOT NULL DEFAULT 0, UNIQUE(app_id, seq));
    CREATE TABLE IF NOT EXISTS usage (component TEXT NOT NULL, app_id TEXT NOT NULL, day INTEGER NOT NULL, calls INTEGER NOT NULL, seconds INTEGER NOT NULL,
      PRIMARY KEY (component, app_id, day));
    CREATE TABLE IF NOT EXISTS epochs (n INTEGER PRIMARY KEY AUTOINCREMENT, settled_at INTEGER NOT NULL, root TEXT NOT NULL, total INTEGER NOT NULL,
      receipts INTEGER NOT NULL, root_ref TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS payouts (epoch INTEGER NOT NULL, wallet TEXT NOT NULL, amount INTEGER NOT NULL, leaf INTEGER NOT NULL,
      claimed_at INTEGER, dest TEXT, ref TEXT, PRIMARY KEY (epoch, wallet));
    CREATE TABLE IF NOT EXISTS earnings (epoch INTEGER NOT NULL, component TEXT NOT NULL, creator TEXT NOT NULL, app_id TEXT NOT NULL,
      amount INTEGER NOT NULL, upstream INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS charges (epoch INTEGER NOT NULL, app_id TEXT NOT NULL, amount INTEGER NOT NULL, shortfall INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS deposits (sig TEXT PRIMARY KEY, app_id TEXT, amount INTEGER NOT NULL, ts INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS withdrawals (id INTEGER PRIMARY KEY, app_id TEXT NOT NULL, amount INTEGER NOT NULL, ref TEXT, ts INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS nonces (pubkey TEXT NOT NULL, nonce TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (pubkey, nonce));
  `);
  try { db.exec('ALTER TABLE receipts ADD COLUMN proved INTEGER NOT NULL DEFAULT 0'); } catch { /* column already there */ }
  try { db.exec('ALTER TABLE components ADD COLUMN verified TEXT'); } catch { /* column already there */ }
  try { db.exec('ALTER TABLE components ADD COLUMN label TEXT'); } catch { /* column already there */ }
  const q = (sql) => db.prepare(sql);
  const meta = (k) => q('SELECT v FROM meta WHERE k = ?').get(k)?.v;
  const setMeta = (k, v) => q('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  const rowToComponent = (r) => r && ({ name: r.name, eco: r.eco, creator: r.creator, model: r.model, rate: r.rate, upstreamBps: r.upstream_bps, deps: JSON.parse(r.deps), chain: r.chain, verified: r.verified || null, createdAt: r.created_at,
    kind: INSTRUMENTS.includes(r.eco) ? 'instrument' : 'package', label: r.label || '' });
  const getComponent = (name) => rowToComponent(q('SELECT * FROM components WHERE name = ?').get(cname(name)));
  const allComponents = () => q('SELECT * FROM components ORDER BY created_at DESC, name').all().map(rowToComponent);
  const rowToApp = (r) => r && ({ id: r.id, name: r.name, owner: r.owner, meterKey: r.meter_key, dependencies: JSON.parse(r.manifest), manifestHash: r.manifest_hash, vault: r.vault, lastSeq: r.last_seq, createdAt: r.created_at });
  const getApp = (id) => rowToApp(q('SELECT * FROM apps WHERE id = ?').get(id));

  // ---- replay protection for signed requests ----
  function useNonce(pubkey, nonce, ts) {
    if (typeof nonce !== 'string' || nonce.length < 8 || nonce.length > 64) throw fail(400, 'bad nonce');
    q('DELETE FROM nonces WHERE ts < ?').run(now() - 3600);
    try { q('INSERT INTO nonces (pubkey, nonce, ts) VALUES (?, ?, ?)').run(pubkey, nonce, ts); }
    catch { throw fail(409, 'request already used'); }
  }

  // ---- registry ----
  // `verifiedBy` is how the API confirmed that this wallet controls the published package (null if it did not).
  function registerComponent(wallet, p, verifiedBy = null) {
    if (!ECOS.includes(p.eco)) throw fail(400, 'unknown ecosystem');
    const instrument = INSTRUMENTS.includes(p.eco);
    if (instrument) {
      // each live network lists its own kind of instrument; the local test ledger accepts either
      if (HOME !== 'local' && p.eco !== INSTRUMENT_HERE) throw fail(400, `instruments on this network are listed as ${INSTRUMENT_HERE}`);
      if (typeof p.name !== 'string' || !isAddress[p.eco](p.name)) throw fail(400, p.eco === 'Solana' ? 'an instrument is listed by its program address on Solana' : 'an instrument is listed by its contract address (0x followed by 40 characters)');
      p.name = cname(p.name);
    } else if (typeof p.name !== 'string' || p.name.length > 100 || !NAME.test(p.name) || L.isEvm(p.name)) throw fail(400, 'invalid package name');
    const label = p.label === undefined || p.label === null ? '' : p.label;
    if (typeof label !== 'string' || label.length > 60 || /[<>\u0000-\u001f]/.test(label)) throw fail(400, 'the display name must be plain text, up to 60 characters');
    if (instrument && !label.trim()) throw fail(400, 'give the instrument a name to show in the registry');
    if (!MODELS.includes(p.model)) throw fail(400, 'unknown royalty model');
    if (p.model === 'rev' ? !isInt(p.rate, 1, 5000) : !isInt(p.rate, 1, 1e9)) throw fail(400, 'rate out of range');
    if (!isInt(p.upstreamBps, 0, 5000)) throw fail(400, 'upstream share must be 0-50%');
    p.chain = HOME;   // payouts go out on the network this ledger settles on
    if (Array.isArray(p.deps) && p.deps.some((d) => typeof d !== 'string')) throw fail(400, 'invalid dependencies');
    const deps = [...new Set(Array.isArray(p.deps) ? p.deps.map(cname) : [])];
    if (deps.length > 20) throw fail(400, 'invalid dependencies');
    return tx(() => {
      const existing = getComponent(p.name);
      // a name belongs to whoever registered it, unless the package's real publisher proves ownership and reclaims it
      if (existing && existing.creator !== wallet && !verifiedBy) throw fail(409, 'that package is registered to another wallet');
      for (const d of deps) {
        if (d === p.name) throw fail(400, 'a component cannot depend on itself');
        if (!getComponent(d)) throw fail(400, `upstream dependency is not registered: ${d}`);
      }
      // no cycles: nothing reachable upstream may lead back to this component
      const seen = new Set(), stack = [...deps];
      while (stack.length) { const n = stack.pop(); if (n === p.name) throw fail(400, 'dependency cycle'); if (seen.has(n)) continue; seen.add(n); stack.push(...(getComponent(n)?.deps || [])); }
      q(`INSERT INTO components (name, eco, creator, model, rate, upstream_bps, deps, chain, created_at, verified, label) VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET creator=excluded.creator, eco=excluded.eco, model=excluded.model, rate=excluded.rate, upstream_bps=excluded.upstream_bps, deps=excluded.deps, chain=excluded.chain, verified=excluded.verified, label=excluded.label`)
        .run(p.name, p.eco, wallet, p.model, p.rate, p.upstreamBps, JSON.stringify(deps), p.chain, now(), verifiedBy, label.trim());
      return getComponent(p.name);
    });
  }

  function listComponents() {
    const apps = q('SELECT manifest FROM apps').all().map((a) => Object.keys(JSON.parse(a.manifest)));
    const calls = new Map(q('SELECT component, SUM(calls) AS c FROM usage WHERE day >= ? GROUP BY component').all(Math.floor(now() / DAY) - 29).map((r) => [r.component, r.c]));
    return allComponents().map((c) => ({ ...c, apps: apps.filter((d) => d.includes(c.name)).length, calls30d: calls.get(c.name) || 0 }));
  }

  // ---- apps and manifests ----
  function checkDeps(deps) {
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) throw fail(400, 'dependencies must be an object');
    const keys = Object.keys(deps);
    if (!keys.length) throw fail(400, 'no dependencies in manifest');
    if (keys.length > 500) throw fail(400, 'too many dependencies');
    const out = {};
    for (const k of keys) { if (k.length > 214 || typeof deps[k] !== 'string' || deps[k].length > 100) throw fail(400, `invalid dependency entry: ${k.slice(0, 40)}`); out[cname(k)] = deps[k]; }
    return Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k]]));
  }
  function scanManifest(body) {
    const deps = checkDeps(body.dependencies);
    const name = typeof body.name === 'string' ? body.name.slice(0, 100) : '';
    return { hash: L.sha256hex(L.canonical({ name, dependencies: deps })), rows: Object.entries(deps).map(([n, version]) => ({ name: n, version, component: getComponent(n) || null })) };
  }
  function registerApp(owner, p) {
    if (typeof p.name !== 'string' || p.name.length > 100 || !NAME.test(p.name)) throw fail(400, 'invalid app name');
    if (!L.isPubkey(p.meterKey)) throw fail(400, 'invalid metering key');
    const deps = checkDeps(p.dependencies);
    const id = L.sha256hex(owner + ':' + p.name).slice(0, 16);
    const hash = L.sha256hex(L.canonical({ name: p.name, dependencies: deps }));
    q(`INSERT INTO apps (id, name, owner, meter_key, manifest, manifest_hash, created_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET meter_key=excluded.meter_key, manifest=excluded.manifest, manifest_hash=excluded.manifest_hash`)
      .run(id, p.name, owner, p.meterKey, JSON.stringify(deps), hash, now());
    return getApp(id);
  }
  function deposit(owner, p) {
    const app = getApp(p.appId);
    if (!app) throw fail(404, 'app not found');
    if (app.owner !== owner) throw fail(403, 'only the app owner can fund its vault');
    if (!isInt(p.amountMicro, 1, 1e12) || app.vault + p.amountMicro > 1e13) throw fail(400, 'amount out of range');
    const credit = () => { q('UPDATE apps SET vault = vault + ? WHERE id = ?').run(p.amountMicro, app.id); return getApp(app.id); };
    // on a chain adapter the tokens move first; the local balance only mirrors a confirmed deposit
    if (chain.deposit && chain.findDeposits) return chain.deposit(owner, app.id, p.amountMicro).then(() => syncVault(app.id));   // credited when seen on chain
    if (chain.deposit) return chain.deposit(owner, app.id, p.amountMicro).then(credit);
    if (chain.async) throw fail(501, 'on this network deposits are made from the app owner\'s own wallet');
    return credit();
  }
  // Real networks: build the deposit transaction for the owner's wallet to sign, then mirror the on-chain balance.
  async function depositTx(p) {
    const app = getApp(p.appId);
    if (!app) throw fail(404, 'app not found');
    if (!chain.depositMessage && !chain.depositRequest) throw fail(501, 'wallet deposits are not available on this ledger');
    if (!isInt(p.amountMicro, 10000, 1e12)) throw fail(400, 'amount out of range');
    const held = await chain.read.tokens(app.owner);
    if (held < p.amountMicro) throw fail(400, `the owner wallet holds ${(held / 1e6).toFixed(2)} USDC, which is less than this deposit`);
    if (chain.depositRequest) return chain.depositRequest(app.owner, app.id, p.amountMicro);   // EVM: the transactions for the owner's wallet
    const msg = await chain.depositMessage(app.owner, app.id, p.amountMicro);
    // Wallets differ in what they accept: current ones want the whole unsigned transaction (one empty
    // signature slot followed by the message), older ones just the message. Both are returned.
    const unsigned = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), msg]);
    return { transaction: L.b58enc(unsigned), message: L.b58enc(msg), owner: app.owner };
  }
  // Credit each confirmed deposit exactly once, keyed by the transaction (and event) it arrived in.
  // Runs on a timer as well as on demand, so a deposit is credited even if the depositor closes the page.
  async function scanDeposits() {
    if (!chain.findDeposits) return 0;
    const { deposits, cursor } = await chain.findDeposits((sig) => !!q('SELECT 1 FROM deposits WHERE sig = ?').get(sig), meta('deposit_cursor') || undefined);
    let credited = 0;
    for (const d of deposits) tx(() => {
      const ok = d.appId && d.amount > 0 && getApp(d.appId);
      if (!q('INSERT OR IGNORE INTO deposits (sig, app_id, amount, ts) VALUES (?,?,?,?)').run(d.sig, ok ? d.appId : null, d.amount, now()).changes) return;
      if (ok) { q('UPDATE apps SET vault = vault + ? WHERE id = ?').run(d.amount, d.appId); credited++; }
    });
    if (cursor) setMeta('deposit_cursor', cursor);   // next scan starts after the last transaction handled
    return credited;
  }
  // The owner takes back vault balance that has not been charged. The balance is reserved first,
  // then paid, and restored if the payment fails.
  function withdraw(owner, p) {
    const app = getApp(p.appId);
    if (!app) throw fail(404, 'app not found');
    if (app.owner !== owner) throw fail(403, 'only the app owner can withdraw from its vault');
    if (!isInt(p.amountMicro, 1, 1e12)) throw fail(400, 'amount out of range');
    if (chain.async && !chain.refund) throw fail(501, 'on this network withdrawals are made from the app owner\'s own wallet');
    tx(() => {
      if (getApp(app.id).vault < p.amountMicro) throw fail(400, 'the vault holds less than that');
      q('UPDATE apps SET vault = vault - ? WHERE id = ?').run(p.amountMicro, app.id);
    });
    const done = (ref) => { q('INSERT INTO withdrawals (app_id, amount, ref, ts) VALUES (?,?,?,?)').run(app.id, p.amountMicro, ref, now()); return { vault: getApp(app.id).vault, amount: p.amountMicro, ref }; };
    const restore = (e) => { q('UPDATE apps SET vault = vault + ? WHERE id = ?').run(p.amountMicro, app.id); throw e; };
    if (!chain.refund) return done('local:withdraw');
    return chain.refund(owner, app.id, p.amountMicro, `${app.id}:${now()}:${p.nonce || ''}`).then(done, restore);
  }
  async function syncVault(appId) {
    const app = getApp(appId);
    if (!app) throw fail(404, 'app not found');
    if (!chain.read) return app;
    if (chain.findDeposits) { await scanDeposits(); return getApp(app.id); }
    const v = await chain.read.vault(app.owner, app.id);
    // while an epoch is between database and chain the two balances legitimately differ
    if (!q('SELECT 1 FROM epochs WHERE root_ref = ?').get(PENDING)) q('UPDATE apps SET vault = ? WHERE id = ?').run(v ? v.balance : 0, app.id);
    return getApp(app.id);
  }
  function listApps(owner) {
    return q('SELECT * FROM apps WHERE owner = ? ORDER BY created_at DESC').all(owner).map(rowToApp).map((a) => {
      const last = q('SELECT amount, shortfall, epoch FROM charges WHERE app_id = ? ORDER BY epoch DESC LIMIT 1').get(a.id);
      const names = Object.keys(a.dependencies);
      return { ...a, royaltyBearing: names.filter((n) => getComponent(n)).length, lastCharge: last || null,
        pendingReceipts: q('SELECT COUNT(*) AS c FROM receipts WHERE app_id = ? AND epoch IS NULL').get(a.id).c,
        provenReceipts: q('SELECT COUNT(*) AS c FROM receipts WHERE app_id = ? AND proved > 0').get(a.id).c, totalReceipts: a.lastSeq };
    });
  }

  // ---- metering receipts (signed by the app's metering key) ----
  // The lock: may this app run these packages? Asked by @remetra/gate from inside a locked package,
  // signed with the app's metering key. A listed package runs only for an app that has declared it
  // and has funds in its vault. A package that is not listed has nothing to charge, so it is allowed.
  function gateCheck(meterKey, p) {
    const app = getApp(p.appId);
    if (!app) throw fail(404, 'app not found');
    if (app.meterKey !== meterKey) throw fail(403, 'this check is not signed by this app\'s metering key');
    const names = p.components;
    if (!Array.isArray(names) || !names.length || names.length > 50 || names.some((x) => typeof x !== 'string' || x.length > 214)) throw fail(400, 'components must be 1-50 package names');
    const results = {};
    for (const name of names) {
      results[name] = !getComponent(name) ? { allowed: true }
        : !Object.hasOwn(app.dependencies, cname(name)) ? { allowed: false, reason: `The app "${app.name}" has not declared ${name}. Add it to the app's package.json and register the app again.` }
        : app.vault <= 0 ? { allowed: false, reason: `The vault for "${app.name}" is empty. Add funds to keep using ${name}.` }
        : { allowed: true };
    }
    return { app: app.name, results, ttl: 3600 };
  }

  function ingestReceipt(meterKey, p, sig) {
    const app = getApp(p.appId);
    if (!app) throw fail(404, 'app not found');
    if (app.meterKey !== meterKey) throw fail(403, 'receipt is not signed by this app\'s metering key');
    if (!isInt(p.seq, 1, 1e12) || p.seq <= app.lastSeq) throw fail(409, `sequence must be greater than ${app.lastSeq}`);
    const t = now(), to = p.to === undefined ? t : p.to;
    if (!isInt(to, t - 40 * DAY, t + 60)) throw fail(400, 'usage window out of range');
    if (!Array.isArray(p.items) || !p.items.length || p.items.length > 200) throw fail(400, 'receipt needs 1-200 items');
    const revenue = p.revenueMicro === undefined ? 0 : p.revenueMicro;
    if (!isInt(revenue, 0, 1e13)) throw fail(400, 'invalid revenue');
    const items = p.items.map((i) => {
      if (!i || typeof i.component !== 'string' || i.component.length > 214) throw fail(400, 'invalid item');
      const calls = i.calls ?? 0, seconds = i.seconds ?? 0;
      if (!isInt(calls, 0, 1e12) || !isInt(seconds, 0, 40 * DAY)) throw fail(400, 'invalid usage counts');
      // `proved` is set by the API only after it has verified the item's zero-knowledge proof
      return i.proved === true && i.zk ? { component: cname(i.component), calls, seconds, zk: i.zk.commitment } : { component: cname(i.component), calls, seconds };
    });
    return tx(() => {
      q('INSERT INTO receipts (app_id, seq, ts, items, revenue, sig, proved) VALUES (?,?,?,?,?,?,?)').run(app.id, p.seq, to, JSON.stringify(items), revenue, sig, items.filter((i) => i.zk).length);
      q('UPDATE apps SET last_seq = ? WHERE id = ?').run(p.seq, app.id);
      let counted = 0;
      for (const i of items) {
        // only components that are registered AND declared in this app's manifest are metered
        if (!(i.component in app.dependencies) || !getComponent(i.component)) continue;
        q(`INSERT INTO usage (component, app_id, day, calls, seconds) VALUES (?,?,?,?,?)
           ON CONFLICT(component, app_id, day) DO UPDATE SET calls = calls + excluded.calls, seconds = seconds + excluded.seconds`)
          .run(i.component, app.id, Math.floor(to / DAY), i.calls, i.seconds);
        counted++;
      }
      return { accepted: true, seq: p.seq, metered: counted, ignored: items.length - counted, proved: items.filter((i) => i.zk).length };
    });
  }

  // ---- royalty maths ----
  function charge(c, u, revenue) {
    if (c.model === 'calls') return Math.floor(u.calls * c.rate / 1000);
    if (c.model === 'hours') return Math.floor(u.seconds * c.rate / 3600);
    return Math.floor(revenue * c.rate / 10000);
  }
  // A component keeps its payment minus upstream_bps, which is shared equally by its registered
  // dependencies, recursively to MAX_DEPTH. Integer maths; rounding dust stays with the payer.
  function split(name, amount, depth = 0, out = [], path = new Set()) {
    const c = getComponent(name);
    const deps = c.deps.filter((d) => !path.has(d) && getComponent(d));
    let passed = 0;
    if (deps.length && depth < MAX_DEPTH && c.upstreamBps > 0) {
      const each = Math.floor(Math.floor(amount * c.upstreamBps / 10000) / deps.length);
      if (each > 0) { path.add(name); for (const d of deps) { split(d, each, depth + 1, out, path); passed += each; } path.delete(name); }
    }
    out.push({ component: name, creator: c.creator, amount: amount - passed, depth });
    return out;
  }

  // ---- settlement: every unsettled receipt becomes part of the next epoch ----
  function settle() {
    return tx(() => {
      const pending = q('SELECT * FROM receipts WHERE epoch IS NULL ORDER BY id').all();
      if (!pending.length) return null;
      const epoch = (q('SELECT MAX(n) AS n FROM epochs').get().n || 0) + 1;
      const byApp = new Map();
      for (const r of pending) {
        const a = byApp.get(r.app_id) || { revenue: 0, use: new Map() };
        a.revenue += r.revenue;
        for (const i of JSON.parse(r.items)) { const u = a.use.get(i.component) || { calls: 0, seconds: 0 }; u.calls += i.calls; u.seconds += i.seconds; a.use.set(i.component, u); }
        byApp.set(r.app_id, a);
      }
      const owed = new Map(); let total = 0;
      for (const [appId, a] of byApp) {
        const app = getApp(appId);
        let lines = [];
        for (const [name, u] of a.use) {
          const c = getComponent(name);
          if (!c || !(name in app.dependencies)) continue;
          const amt = charge(c, u, a.revenue);
          if (amt > 0) lines.push({ name, amt });
        }
        const want = lines.reduce((s, l) => s + l.amt, 0);
        if (want > app.vault) lines = lines.map((l) => ({ name: l.name, amt: Math.floor(l.amt * app.vault / want) })).filter((l) => l.amt > 0);  // vault short: pay pro rata
        const paid = lines.reduce((s, l) => s + l.amt, 0);
        q('UPDATE apps SET vault = vault - ? WHERE id = ?').run(paid, appId);
        q('INSERT INTO charges (epoch, app_id, amount, shortfall) VALUES (?,?,?,?)').run(epoch, appId, paid, want - paid);
        for (const l of lines) for (const s of split(l.name, l.amt)) {
          if (s.amount <= 0) continue;
          q('INSERT INTO earnings (epoch, component, creator, app_id, amount, upstream) VALUES (?,?,?,?,?,?)').run(epoch, s.component, s.creator, appId, s.amount, s.depth > 0 ? 1 : 0);
          owed.set(s.creator, (owed.get(s.creator) || 0) + s.amount);
        }
        total += paid;
      }
      const wallets = [...owed.keys()].sort();
      const leaves = wallets.map((w) => L.leafHash(epoch, w, owed.get(w)));
      const root = L.merkleRoot(leaves);
      const ref = chain.async ? PENDING : chain.postRoot(epoch, root, total);   // async chains are anchored by anchor()
      q('INSERT INTO epochs (n, settled_at, root, total, receipts, root_ref) VALUES (?,?,?,?,?,?)').run(epoch, now(), root, total, pending.length, ref);
      wallets.forEach((w, i) => q('INSERT INTO payouts (epoch, wallet, amount, leaf) VALUES (?,?,?,?)').run(epoch, w, owed.get(w), i));
      q('UPDATE receipts SET epoch = ? WHERE epoch IS NULL').run(epoch);
      return { epoch, root, total, receipts: pending.length, creators: wallets.length, rootRef: ref };
    });
  }

  // Settle when an epoch's worth of time has passed since the last one. The clock lives in the
  // database, so restarting or redeploying the server never delays or skips an epoch.
  function tick(epochSeconds) {
    const mark = Number(q("SELECT v FROM meta WHERE k = 'epoch_mark'").get()?.v || 0);
    const last = Math.max(mark, q('SELECT MAX(settled_at) AS m FROM epochs').get().m || 0);
    if (last && now() - last < epochSeconds) return null;
    q("INSERT INTO meta (k, v) VALUES ('epoch_mark', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(now()));
    return last ? settle() : null;   // the very first run only starts the clock
  }

  // A consistent copy of the whole ledger in one file (safe while the server is running).
  function backup(file) { db.exec(`VACUUM INTO '${String(file).replace(/'/g, "''")}'`); return file; }
  // What is owed right now: every vault balance plus every payout not yet claimed.
  const liabilities = () => q('SELECT COALESCE(SUM(vault), 0) AS a FROM apps').get().a + q('SELECT COALESCE(SUM(amount), 0) AS a FROM payouts WHERE claimed_at IS NULL').get().a;
  const pendingAnchors = () => q('SELECT COUNT(*) AS c, MIN(settled_at) AS oldest FROM epochs WHERE root_ref = ?').get(PENDING);
  const stuckClaims = () => q('SELECT COUNT(*) AS c FROM payouts WHERE ref = ? AND claimed_at < ?').get(PENDING, now() - 600).c;

  // Post every not-yet-anchored epoch to the chain, oldest first. One run at a time; safe to retry.
  let anchoring = null;
  function anchor() {
    if (!chain.async) return Promise.resolve([]);
    anchoring ||= (async () => {
      const done = [];
      for (const e of q('SELECT * FROM epochs WHERE root_ref = ? ORDER BY n').all(PENDING)) {
        const charges = q('SELECT c.app_id AS appId, c.amount, a.owner FROM charges c JOIN apps a ON a.id = c.app_id WHERE c.epoch = ? AND c.amount > 0').all(e.n);
        const ref = await chain.postRoot(e.n, e.root, e.total, charges);
        q('UPDATE epochs SET root_ref = ? WHERE n = ?').run(ref, e.n);
        done.push({ epoch: e.n, rootRef: ref });
      }
      return done;
    })().finally(() => { anchoring = null; });
    return anchoring;
  }

  // ---- payouts and claims ----
  function proofFor(epoch, wallet) {
    const rows = q('SELECT wallet, amount, leaf FROM payouts WHERE epoch = ? ORDER BY leaf').all(epoch);
    const leaves = rows.map((r) => L.leafHash(epoch, r.wallet, r.amount));
    const me = rows.find((r) => r.wallet === wallet);
    return me ? { leaves, index: me.leaf, proof: L.merkleProof(leaves, me.leaf), amount: me.amount } : null;
  }
  function payoutsFor(wallet) {
    return q(`SELECT p.*, e.root, e.settled_at, e.root_ref FROM payouts p JOIN epochs e ON e.n = p.epoch WHERE p.wallet = ? ORDER BY p.epoch DESC`).all(wallet)
      .map((r) => ({ epoch: r.epoch, amount: r.amount, root: r.root, rootRef: r.root_ref, settledAt: r.settled_at, claimedAt: r.claimed_at, dest: r.dest, ref: r.ref, proof: proofFor(r.epoch, wallet).proof }));
  }
  function claim(wallet, p) {
    // payouts go out on the one network this ledger settles on
    p.dest ??= HOME;
    if (p.dest !== HOME) throw fail(400, HOME === 'local' ? 'this test ledger pays out locally only' : `payouts are on ${HOME[0].toUpperCase() + HOME.slice(1)} only`);
    // reserve the payout first so two requests cannot both pay it, then pay, then record the reference
    const { amount, proof } = tx(() => {
      const row = q('SELECT * FROM payouts WHERE epoch = ? AND wallet = ?').get(p.epoch, wallet);
      if (!row) throw fail(404, 'no payout for this wallet in that epoch');
      if (row.claimed_at) throw fail(409, 'already claimed');
      const e = q('SELECT root, root_ref FROM epochs WHERE n = ?').get(p.epoch), pf = proofFor(p.epoch, wallet);
      if (e.root_ref === PENDING) throw fail(409, 'this epoch is still being anchored on chain; try again shortly');
      if (!L.merkleVerify(L.leafHash(p.epoch, wallet, row.amount), pf.proof, e.root)) throw fail(500, 'payout does not match the epoch root');
      q('UPDATE payouts SET claimed_at = ?, dest = ?, ref = ? WHERE epoch = ? AND wallet = ?').run(now(), p.dest, PENDING, p.epoch, wallet);
      return { amount: row.amount, proof: pf.proof };
    });
    const paid = (ref) => { q('UPDATE payouts SET ref = ? WHERE epoch = ? AND wallet = ?').run(ref, p.epoch, wallet); return { epoch: p.epoch, amount, dest: p.dest, ref }; };
    const release = (e) => { q('UPDATE payouts SET claimed_at = NULL, dest = NULL, ref = NULL WHERE epoch = ? AND wallet = ?').run(p.epoch, wallet); throw e; };
    let out;
    try { out = chain.pay(p.epoch, wallet, amount, p.dest, proof); } catch (e) { release(e); }
    return out instanceof Promise ? out.then(paid, release) : paid(out);
  }

  // Pay every settled, published payout that nobody has claimed yet, oldest first, without waiting
  // to be asked. Each payout goes through claim(), so it is reserved, paid and recorded exactly as a
  // manual claim is, and a payout that fails is released and tried again on the next run.
  // Payouts under `minMicro` are left for the creator to claim by hand.
  let paying = null;
  function payAll(minMicro = 0) {
    paying ||= (async () => {
      const paid = [], failed = [];
      const due = q('SELECT p.epoch, p.wallet, p.amount FROM payouts p JOIN epochs e ON e.n = p.epoch WHERE p.claimed_at IS NULL AND e.root_ref != ? AND p.amount >= ? ORDER BY p.epoch, p.leaf').all(PENDING, minMicro);
      for (const d of due) {
        try { const r = await claim(d.wallet, { epoch: d.epoch }); paid.push({ epoch: d.epoch, wallet: d.wallet, amount: d.amount, ref: r.ref }); }
        catch (e) { if (e.status !== 409) failed.push({ epoch: d.epoch, wallet: d.wallet, amount: d.amount, error: e.message }); }
      }
      return { paid, failed };
    })().finally(() => { paying = null; });
    return paying;
  }

  // ---- reporting ----
  function creatorSummary(wallet) {
    const today = Math.floor(now() / DAY), since = today - 29;
    const mine = listComponents().filter((c) => c.creator === wallet);
    const names = mine.map((c) => c.name), marks = names.map(() => '?').join(',') || "''";
    const daily = Array(30).fill(0);
    if (names.length) for (const r of q(`SELECT day, SUM(calls) AS c FROM usage WHERE day >= ? AND component IN (${marks}) GROUP BY day`).all(since, ...names)) if (r.day <= today) daily[r.day - since] = r.c;
    const earned = new Map(q(`SELECT e.component, SUM(e.amount) AS a FROM earnings e JOIN epochs p ON p.n = e.epoch WHERE e.creator = ? AND p.settled_at >= ? GROUP BY e.component`).all(wallet, now() - 30 * DAY).map((r) => [r.component, r.a]));
    const recent = q(`SELECT e.epoch, e.component, e.amount, e.upstream, a.name AS app FROM earnings e JOIN apps a ON a.id = e.app_id WHERE e.creator = ? ORDER BY e.epoch DESC, e.amount DESC LIMIT 5`).all(wallet);
    const last = q('SELECT epoch, amount FROM payouts WHERE wallet = ? ORDER BY epoch DESC LIMIT 1').get(wallet);
    return { wallet, components: mine.map((c) => ({ ...c, earned30d: earned.get(c.name) || 0 })), daily, recent,
      claimable: q('SELECT COALESCE(SUM(amount), 0) AS a FROM payouts WHERE wallet = ? AND claimed_at IS NULL').get(wallet).a, lastEpoch: last || null };
  }
  const status = () => ({ ledger: chain.name, instrument: INSTRUMENT_HERE, ...(chain.evm ? { evm: chain.evm } : {}), faucet: !chain.async || !!chain.deposit, custody: chain.custody || (chain.async ? 'program' : 'local'), epochs: q('SELECT COUNT(*) AS c FROM epochs').get().c, components: q('SELECT COUNT(*) AS c FROM components').get().c,
    pendingReceipts: q('SELECT COUNT(*) AS c FROM receipts WHERE epoch IS NULL').get().c });
  const listEpochs = () => q('SELECT * FROM epochs ORDER BY n DESC LIMIT 50').all();

  return { db, useNonce, registerComponent, listComponents, getComponent, scanManifest, registerApp, deposit, depositTx, syncVault, scanDeposits, withdraw, listApps, getApp, ingestReceipt, split, settle, tick, anchor, backup, liabilities, pendingAnchors, stuckClaims, payAll, gateCheck, chain, payoutsFor, claim, creatorSummary, status, listEpochs };
}

module.exports = { create, ECOS, MODELS, DESTS, NAME, INSTRUMENT, INSTRUMENTS };
