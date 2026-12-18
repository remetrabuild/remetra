// Remetra metering SDK for Node. Counts calls into registered components and periodically
// sends a signed usage receipt. Only counts leave the process: no arguments, results or user data.
//
//   const { createMeter } = require('./sdk/meter');
//   const meter = await createMeter({ endpoint: 'http://localhost:8080', appId, secretKey: process.env.REMETRA_METER_KEY });
//   const pdf = meter.wrap('@northwind/pdf-render', require('@northwind/pdf-render'));   // JS modules
//   const img = await meter.instantiateWasm('img-codec', wasmBytes, imports);            // WebAssembly modules
//   ...use them as normal...
//   await meter.flush();   // also runs on an interval
//
// Zero-knowledge receipts: each component's calls are kept in private buckets (by function name).
// When the proving files are present (zk/build), every receipt item carries a proof that its total
// is the sum of a committed bucket breakdown, without revealing the breakdown. See zk/index.js.
const L = require('../backend/lib');
// Zero-knowledge proving (zk/) is optional. Without it, counts are still kept in the same sixteen
// private buckets, and receipts are sent without a proof.
let zk;
try { zk = require('../zk'); } catch {
  const sha = (s) => require('crypto').createHash('sha256').update(s).digest();
  zk = {
    SLOTS: 16,
    bucket: (name) => sha('remetra-bucket:' + name)[0] % 16,
    canProve: () => false,
    prove: () => { throw new Error('zero-knowledge proving is not installed'); },
    context: () => '0',
  };
}
const METER = Symbol.for('remetra.meter'), GATED = Symbol.for('remetra.gated');   // shared with @remetra/gate

async function createMeter({ endpoint = 'https://remetra.xyz', appId, secretKey, flushMs = 60000, revenue = () => 0, prove = 'auto' }) {
  if (!appId || !secretKey) throw new Error('appId and secretKey are required');
  const useZk = prove === true || (prove === 'auto' && zk.canProve());
  if (prove === true && !zk.canProve()) throw new Error('zero-knowledge proving files are missing');
  const kp = L.keypair(secretKey), base = endpoint.replace(/\/+$/, '') + '/api';
  // a brief network drop while starting must not stop the app: try a few times before giving up
  let info, lastErr;
  for (let i = 0; i < 4 && !info; i++) {
    try { info = await (await fetch(`${base}/apps/${appId}`)).json(); }
    catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 400 * (i + 1))); }
  }
  if (!info) throw new Error('REMETRA: could not reach ' + base + ': ' + lastErr.message);
  if (info.error) throw new Error('REMETRA: ' + info.error);
  let seq = info.lastSeq;
  const counts = new Map();   // component -> { buckets: number[], since }
  const entry = (name) => { if (!counts.has(name)) counts.set(name, { buckets: Array(zk.SLOTS).fill(0), since: Date.now() }); return counts.get(name); };
  const slots = new Map();
  const slot = (key) => { if (!slots.has(key)) slots.set(key, zk.bucket(key)); return slots.get(key); };

  // The one counting primitive. `key` is the function or export name; it only picks a private bucket.
  function record(name, key = '', n = 1) { entry(name).buckets[slot(String(key))] += n; }

  function wrap(name, target) {
    if (target && target[GATED]) return target;   // a locked package already counts its own calls
    const e = entry(name);
    let proxy = null;   // declared before fn so the wrapper can compare against it safely
    const fn = (f, self, b) => function (...args) { e.buckets[b]++; return f.apply(this === undefined || this === proxy ? self : this, args); };
    if (typeof target === 'function') { const w = fn(target, undefined, slot(target.name || '')); return Object.assign(w, target); }
    const cache = new Map();
    proxy = new Proxy(target, { get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (typeof v !== 'function') return v;
      if (!cache.has(k)) cache.set(k, fn(v, t, slot(String(k))));
      return cache.get(k);
    } });
    return proxy;
  }

  // WebAssembly: meter every exported function of an instance. Memories, tables and globals pass through untouched.
  function wrapWasm(name, instance) {
    const e = entry(name), src = instance.exports || instance, out = {};
    for (const [k, v] of Object.entries(src)) {
      if (typeof v !== 'function') { out[k] = v; continue; }
      const b = slot(k);
      out[k] = (...args) => { e.buckets[b]++; return v(...args); };
    }
    return Object.freeze(out);
  }
  async function instantiateWasm(name, bytes, imports = {}) {
    const { instance } = await WebAssembly.instantiate(bytes, imports);
    return wrapWasm(name, instance);
  }

  async function flush() {
    const t = Date.now(), items = [], next = seq + 1;
    for (const [component, e] of counts) {
      const sent = e.buckets.slice(), calls = sent.reduce((a, b) => a + b, 0), seconds = Math.floor((t - e.since) / 1000);
      if (!calls && !seconds) continue;
      const item = { component, calls, seconds };
      if (useZk && calls) { const p = await zk.prove(sent, zk.context(appId, next, component)); item.zk = { commitment: p.commitment, proof: p.proof }; }
      items.push({ item, e, sent, seconds });
    }
    if (!items.length) return null;
    const body = L.signed(kp, 'receipt.submit', { appId, seq: next, items: items.map((i) => i.item), revenueMicro: Math.max(0, Math.floor(Number(await revenue()) || 0)) });
    const res = await fetch(`${base}/receipts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json();
    if (!res.ok) throw new Error('Remetra receipt rejected: ' + out.error);   // counts are kept and retried on the next flush
    seq = next;
    for (const i of items) { i.sent.forEach((n, b) => { i.e.buckets[b] -= n; }); i.e.since += i.seconds * 1000; }
    return out;
  }

  // The lock: asks whether this app may run the named packages (see @remetra/gate). A refusal is an
  // answer, not an error; this only throws when Remetra cannot be reached, so callers can keep going.
  async function gate(components) {
    const res = await fetch(`${base}/gate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(L.signed(kp, 'gate.check', { appId, components })) });
    const out = await res.json().catch(() => ({}));
    if (res.ok) return out;
    if (res.status >= 400 && res.status < 500 && res.status !== 429) return { results: Object.fromEntries(components.map((c) => [c, { allowed: false, reason: out.error || 'Remetra refused this app.' }])), ttl: 60 };
    throw new Error('Remetra gate unavailable (' + res.status + ')');
  }

  const timer = setInterval(() => flush().catch((e) => console.error(e.message)), flushMs);
  timer.unref();
  const handle = { appId, record, gate };
  globalThis[METER] = handle;   // locked packages in this process find the meter here
  return { wrap, wrapWasm, instantiateWasm, record, gate, flush, stop: async () => { clearInterval(timer); if (globalThis[METER] === handle) delete globalThis[METER]; return flush(); }, pubkey: kp.pubkey, proving: useZk };
}

module.exports = { createMeter };
