// Remetra gate: lets a package run only for apps that have a funded Remetra account.
//
// In the package's main file:
//
//   const { protect } = require('@remetra/gate');
//   module.exports = protect('@you/package', { render, parse });
//
// The app that uses the package starts the Remetra SDK once (createMeter). The gate finds that
// meter, asks Remetra whether the app has declared this package and has funds in its vault, and
// from then on counts every call into the app's usage. Nothing else is needed in the app.
//
//   - A paid-up app: the package works as normal, and its usage is metered automatically.
//   - No Remetra account, the package not declared, or an empty vault: calls throw RemetraGateError.
//   - Remetra unreachable: the package keeps working. An outage never breaks a paying app.
//
// This file has no dependencies and never sees arguments or results: it only counts calls.
const METER = Symbol.for('remetra.meter');   // set by @remetra/sdk's createMeter
const GATED = Symbol.for('remetra.gated');   // marks exports that already meter themselves
const HELP = 'https://remetra.xyz/app';

class RemetraGateError extends Error {
  constructor(pkg, reason) {
    super(`${pkg} only runs for apps with a funded Remetra account. ${reason} Set one up at ${HELP}`);
    this.name = 'RemetraGateError'; this.code = 'REMETRA_GATE'; this.package = pkg; this.reason = reason;
  }
}
const NO_METER = 'This app has not started the Remetra SDK (createMeter from @remetra/sdk).';

// One watcher per package name: it keeps the verdict fresh and holds counts until a meter appears.
const watchers = new Map();
function watch(name, { graceMs = 15000, retryMs = 60000 } = {}) {
  if (watchers.has(name)) return watchers.get(name);
  const started = Date.now(), held = new Map();
  const w = { state: 'pending', reason: '', checks: 0, timer: null };
  const meter = () => globalThis[METER];
  w.count = (key) => { const m = meter(); if (m) m.record(name, key, 1); else held.set(key, (held.get(key) || 0) + 1); };
  w.check = async () => {
    let next = retryMs;
    const m = meter();
    if (!m) {
      if (Date.now() - started >= graceMs) { w.state = 'denied'; w.reason = NO_METER; }
      else next = Math.min(250, graceMs);   // an app may create its meter a moment after loading its packages
    } else {
      for (const [k, n] of held) m.record(name, k, n);
      held.clear();
      try {
        const r = await m.gate([name]), v = r.results[name];
        w.checks++;
        if (v.allowed) { w.state = 'allowed'; w.reason = ''; next = Math.max(60, r.ttl || 3600) * 1000; }
        else { w.state = 'denied'; w.reason = v.reason; }
      } catch { /* Remetra could not be reached: keep the current verdict and try again */ }
    }
    w.timer = setTimeout(w.check, next);
    if (w.timer.unref) w.timer.unref();   // never keeps the app alive
  };
  w.guard = (key) => { if (w.state === 'denied') throw new RemetraGateError(name, w.reason); w.count(key); };
  w.timer = setTimeout(w.check, 0);
  if (w.timer.unref) w.timer.unref();
  watchers.set(name, w);
  return w;
}

// Returns `target` (an object of functions, or one function) so that it only works for funded apps.
function protect(name, target, options) {
  if (typeof name !== 'string' || !name) throw new TypeError('protect(name, exports): name must be the published package name');
  const w = watch(name, options);
  if (typeof target === 'function') {
    const f = function (...args) { w.guard(target.name || ''); return target.apply(this, args); };
    return Object.assign(f, target, { [GATED]: true });
  }
  const cache = new Map();
  const proxy = new Proxy(target, { get(t, k, r) {
    if (k === GATED) return true;
    const v = Reflect.get(t, k, r);
    if (typeof v !== 'function') return v;
    if (!cache.has(k)) cache.set(k, function (...args) { w.guard(String(k)); return v.apply(this === undefined || this === proxy ? t : this, args); });
    return cache.get(k);
  } });
  return proxy;
}

// For packages with an async entry point: resolves once the app is confirmed, rejects if it is not.
async function ready(name, options) {
  const w = watch(name, options), grace = (options && options.graceMs) ?? 15000, t0 = Date.now();
  while (w.state === 'pending' && !w.checks && Date.now() - t0 < grace + 2000) await new Promise((r) => setTimeout(r, 50));
  if (w.state === 'denied') throw new RemetraGateError(name, w.reason);
  return true;
}

// The current verdict for a package: 'pending' (not yet known, calls allowed), 'allowed' or 'denied'.
const status = (name) => { const w = watchers.get(name); return w ? { state: w.state, reason: w.reason } : null; };
// Test helper: forget everything and stop the timers.
const reset = () => { for (const w of watchers.values()) clearTimeout(w.timer); watchers.clear(); };

module.exports = { protect, ready, status, reset, RemetraGateError };
