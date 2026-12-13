// Package ownership: is the wallet registering a package the one its publisher chose?
//
// Only someone who can publish the package (or push to its repository) can make any of these true:
//   npm        a "remetra": { "wallet": "<address>" } field in the published package.json
//   PyPI       a project URL (any label) that contains the wallet address
//   any        a file named .remetra in the root of the package's GitHub repository, containing the wallet address
// The repository is the one the registry itself lists for the package, so it cannot be pointed elsewhere by the caller.
const UA = { 'User-Agent': 'remetra-verifier', Accept: 'application/json' };
// EVM addresses are not case-sensitive (people paste them checksummed or not); other wallets are.
const EVM = /^0x[0-9a-fA-F]{40}$/;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && (EVM.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b);
const within = (text, wallet) => (EVM.test(wallet) ? String(text).toLowerCase().includes(wallet.toLowerCase()) : String(text).includes(wallet));

function create(fetchImpl = fetch) {
  const get = async (url, as = 'json') => {
    const res = await fetchImpl(url, { headers: UA, signal: AbortSignal.timeout(10000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`registry answered ${res.status}`);
    return as === 'json' ? res.json() : res.text();
  };
  const githubRepo = (u) => { const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i.exec(String(u || '')); return m ? `${m[1]}/${m[2]}` : null; };
  async function repoProof(repoUrl, wallet) {
    const repo = githubRepo(repoUrl);
    if (!repo) return false;
    const text = await get(`https://raw.githubusercontent.com/${repo}/HEAD/.remetra`, 'text').catch(() => null);
    return typeof text === 'string' && text.length < 2000 && text.split(/\s+/).some((w) => same(w, wallet));
  }

  // -> { exists, verified, method }
  async function ownership(eco, name, wallet, rpc) {
    if (eco === 'npm') {
      const j = await get(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`);
      if (!j) return { exists: false, verified: false };
      if (j.remetra && same(j.remetra.wallet, wallet)) return { exists: true, verified: true, method: 'npm package.json' };
      const repo = typeof j.repository === 'string' ? j.repository : j.repository && j.repository.url;
      return { exists: true, verified: await repoProof(repo, wallet), method: 'repository file' };
    }
    if (eco === 'PyPI') {
      const j = await get(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
      if (!j) return { exists: false, verified: false };
      const urls = Object.values((j.info && j.info.project_urls) || {}).map(String);
      if (urls.some((u) => within(u, wallet))) return { exists: true, verified: true, method: 'PyPI project URL' };
      for (const u of urls) if (await repoProof(u, wallet)) return { exists: true, verified: true, method: 'repository file' };
      return { exists: true, verified: false };
    }
    if (eco === 'crates.io') {
      const j = await get(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`);
      if (!j || !j.crate) return { exists: false, verified: false };
      return { exists: true, verified: await repoProof(j.crate.repository, wallet), method: 'repository file' };
    }
    if (eco === 'Solana') {
      // An instrument is a program. It belongs to the wallet that can upgrade it: its upgrade authority.
      if (!rpc) return { exists: false, verified: false, offline: true };
      const account = async (address) => {
        const res = await fetchImpl(rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [address, { encoding: 'base64', commitment: 'confirmed' }] }), signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`network answered ${res.status}`);
        const j = await res.json();
        if (j.error) throw new Error(j.error.message || 'network error');
        const v = j.result && j.result.value;
        return v ? { owner: v.owner, executable: !!v.executable, data: Buffer.from(v.data[0], 'base64') } : null;
      };
      const program = await account(name);
      if (!program || !program.executable) return { exists: false, verified: false };
      // only an upgradeable program names an owner: its account points at a second account that holds the authority
      if (program.owner !== 'BPFLoaderUpgradeab1e11111111111111111111111' || program.data.length < 36 || program.data.readUInt32LE(0) !== 2) return { exists: true, verified: false };
      const data = await account(b58(program.data.subarray(4, 36)));
      if (!data || data.data.length < 45 || data.data.readUInt32LE(0) !== 3 || data.data[12] !== 1) return { exists: true, verified: false };   // no authority: the program is final
      return b58(data.data.subarray(13, 45)) === wallet ? { exists: true, verified: true, method: 'program upgrade authority' } : { exists: true, verified: false };
    }
    if (eco === 'Elysium') {
      // An instrument is a contract. It belongs to the wallet the contract itself names as its owner or admin.
      if (!rpc) return { exists: false, verified: false, offline: true };
      const call = async (method, params) => {
        const res = await fetchImpl(rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`network answered ${res.status}`);
        return res.json();
      };
      const code = await call('eth_getCode', [name, 'latest']);
      if (code.error) throw new Error(code.error.message || 'network error');
      if (!code.result || code.result === '0x') return { exists: false, verified: false };
      for (const [selector, fn] of [['0x8da5cb5b', 'owner()'], ['0xf851a440', 'admin()']]) {
        const r = await call('eth_call', [{ to: name, data: selector }, 'latest']);
        if (r.error || typeof r.result !== 'string' || r.result.length !== 66) continue;   // the contract has no such function
        if (same('0x' + r.result.slice(26), wallet)) return { exists: true, verified: true, method: 'contract ' + fn };
      }
      return { exists: true, verified: false };
    }
    return { exists: false, verified: false };
  }
  return { ownership };
}

// base58, for reading addresses out of account data
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(buf) {
  let v = BigInt('0x' + (buf.toString('hex') || '0')), s = '';
  while (v > 0n) { s = B58[Number(v % 58n)] + s; v /= 58n; }
  for (const b of buf) { if (b === 0) s = '1' + s; else break; }
  return s;
}

const HOWTO = {
  Solana: 'connect the wallet that is the program\'s upgrade authority. A program whose upgrade authority has been removed cannot be listed',
  Elysium: 'connect the wallet that the contract reports as its owner() or admin(). The contract must expose one of those two functions',
  npm: 'add "remetra": { "wallet": "<your wallet address>" } to package.json and publish a new version, or add a file named .remetra containing your wallet address to the root of the package\'s GitHub repository',
  PyPI: 'add a project URL containing your wallet address and publish a new release, or add a file named .remetra containing your wallet address to the root of the package\'s GitHub repository',
  'crates.io': 'add a file named .remetra containing your wallet address to the root of the crate\'s GitHub repository (the one listed on crates.io)',
};

module.exports = { create, HOWTO, ...create() };
