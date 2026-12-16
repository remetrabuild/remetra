// Ownership verification, health reporting and backups, through the real API with a file database.
// Package registries are stubbed, so the test needs no network.
const os = require('os');
const fs = require('fs');
const path = require('path');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'remetra-ops-'));
process.env.REMETRA_DB = path.join(TMP, 'ledger.db');
process.env.REMETRA_VERIFY_OWNERSHIP = '1';
process.env.REMETRA_ADMIN_TOKEN = 'test-admin-token';
delete process.env.REMETRA_CHAIN;
delete process.env.REMETRA_DEV;

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const L = require('../backend/lib');

const publisher = L.keypair(), squatter = L.keypair(), repoOwner = L.keypair(), pyOwner = L.keypair();
// what the registries would answer
const REGISTRY = {
  'https://registry.npmjs.org/claimed-pkg/latest': { name: 'claimed-pkg', remetra: { wallet: publisher.pubkey } },
  'https://registry.npmjs.org/@scope%2Frepo-pkg/latest': { name: '@scope/repo-pkg', repository: { url: 'git+https://github.com/acme/repo-pkg.git' } },
  'https://raw.githubusercontent.com/acme/repo-pkg/HEAD/.remetra': repoOwner.pubkey + '\n',
  'https://registry.npmjs.org/plain-pkg/latest': { name: 'plain-pkg', repository: 'github:acme/plain-pkg' },
  'https://pypi.org/pypi/py-pkg/json': { info: { project_urls: { Source: 'https://github.com/acme/py-pkg', Remetra: 'https://remetra.xyz/#' + pyOwner.pubkey } } },
  'https://crates.io/api/v1/crates/some-crate': { crate: { repository: 'https://github.com/acme/repo-pkg' } },
};
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
  const hit = REGISTRY[u];
  if (hit === undefined) return new Response('not found', { status: 404 });
  return typeof hit === 'string' ? new Response(hit) : Response.json(hit);
};

const api = require('../backend/api');
let server, base;
test.before(async () => {
  server = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => { server.close(); api.core.db.close(); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows may still hold the file for a moment */ } });
const register = async (kp, name, eco = 'npm') => {
  const r = await realFetch(base + '/components', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(L.signed(kp, 'component.register', { name, eco, model: 'calls', rate: 1000, upstreamBps: 0, deps: [] })) });
  return { status: r.status, ...(await r.json()) };
};

test('a package can only be registered by the wallet its publisher named', async () => {
  const no = await register(squatter, 'claimed-pkg');
  assert.equal(no.status, 403);
  assert.match(no.error, /not confirmed for this wallet.*package\.json/);
  const yes = await register(publisher, 'claimed-pkg');
  assert.deepEqual([yes.status, yes.component.creator, yes.component.verified], [200, publisher.pubkey, 'npm package.json']);
});

test('a .remetra file in the listed repository also proves ownership, across ecosystems', async () => {
  const npm = await register(repoOwner, '@scope/repo-pkg');
  assert.deepEqual([npm.status, npm.component.verified], [200, 'repository file']);
  const crate = await register(repoOwner, 'some-crate', 'crates.io');
  assert.deepEqual([crate.status, crate.component.verified], [200, 'repository file']);
  assert.equal((await register(squatter, 'some-crate', 'crates.io')).status, 403);
  const py = await register(pyOwner, 'py-pkg', 'PyPI');
  assert.deepEqual([py.status, py.component.verified], [200, 'PyPI project URL']);
});

test('unpublished packages and packages with no proof are refused', async () => {
  const missing = await register(publisher, 'does-not-exist');
  assert.equal(missing.status, 404);
  assert.match(missing.error, /not found on npm/);
  assert.equal((await register(publisher, 'plain-pkg')).status, 403);
});

test('a proven publisher reclaims a name someone else registered first', () => {
  const core = require('../backend/core').create(':memory:');
  const early = L.keypair(), real = L.keypair(), terms = { name: 'popular', eco: 'npm', model: 'calls', rate: 1, upstreamBps: 0, deps: [] };
  core.registerComponent(early.pubkey, terms);
  assert.throws(() => core.registerComponent(real.pubkey, terms), /another wallet/);
  const c = core.registerComponent(real.pubkey, terms, 'npm package.json');
  assert.deepEqual([c.creator, c.verified], [real.pubkey, 'npm package.json']);
  assert.throws(() => core.registerComponent(early.pubkey, terms), /another wallet/);
});

test('status reports healthy, and reports a problem until it is resolved', async () => {
  const get = async () => { const r = await realFetch(base + '/status'); return { status: r.status, ...(await r.json()) }; };
  await api.checkHealth();
  const ok = await get();
  assert.deepEqual([ok.status, ok.ok, ok.issues], [200, true, []]);
  assert.equal(typeof ok.lastBackup, 'number', 'a backup was taken at startup');
  // a payout root left unpublished for over 15 minutes is a problem
  api.core.db.prepare("INSERT INTO epochs (n, settled_at, root, total, receipts, root_ref) VALUES (1, ?, 'ab', 0, 0, 'pending')").run(Math.floor(Date.now() / 1000) - 1000);
  await api.checkHealth();
  const bad = await get();
  assert.deepEqual([bad.status, bad.ok], [503, false]);
  assert.match(bad.issues.join(' '), /have not been published for over 15 minutes/);
  api.core.db.prepare('DELETE FROM epochs WHERE n = 1').run();
  await api.checkHealth();
  assert.equal((await get()).ok, true);
});

test('backups: one on disk, and a download that needs the admin token', async () => {
  const dir = path.join(TMP, 'backups');
  assert.ok(fs.readdirSync(dir).some((f) => /^remetra-\d{8}T\d{4}\.db$/.test(f)), 'a dated backup file exists');
  assert.equal((await realFetch(base + '/admin/backup')).status, 404);
  assert.equal((await realFetch(base + '/admin/backup', { headers: { Authorization: 'Bearer wrong-token-000' } })).status, 404);
  const good = await realFetch(base + '/admin/backup', { headers: { Authorization: 'Bearer test-admin-token' } });
  assert.equal(good.status, 200);
  const bytes = Buffer.from(await good.arrayBuffer());
  assert.equal(bytes.subarray(0, 15).toString(), 'SQLite format 3');
  // the copy really is the ledger: it contains the components registered above
  const copy = path.join(TMP, 'copy.db'); fs.writeFileSync(copy, bytes);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(copy);
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM components').get().c >= 4);
  db.close();
});
