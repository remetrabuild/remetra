// Solana settlement WITHOUT a custom program, so nothing has to be deployed or rent-funded.
//
//   deposits  the app owner sends USDC to the Remetra treasury account, with a memo naming the app
//   roots     each epoch's payout root is published on chain as a memo (public, timestamped, permanent)
//   claims    the treasury sends USDC straight to the creator's wallet
//
// Trade-off against the program version: the treasury key holds the deposited funds and the proof
// check happens in the backend, not on chain. Anyone can still audit payouts against the published roots.
const S = require('./solana');
const { b58enc } = require('./lib');

const MEMO = S.pk('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const TAG = 'remetra:v1';
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const meta = (key, w = false, s = false) => ({ key, w, s });
const memo = (text) => ({ program: MEMO, keys: [], data: Buffer.from(text, 'utf8') });
const transfer = (from, to, authority, amount) => ({ program: S.TOKEN, keys: [meta(from, true), meta(to, true), meta(authority, false, true)], data: Buffer.concat([Buffer.from([3]), u64(amount)]) });

function adapter({ rpc: url, mint, key, faucet = false, label = 'solana' }) {
  const rpc = S.rpcClient(url), mintKey = S.pk(mint), treasury = S.ataOf(key.pub, mintKey);
  const ref = (sig) => 'solana:' + sig;
  const tokens = async (account) => { const a = await rpc.account(account); return a ? Number(a.data.readBigUInt64LE(64)) : 0; };

  const postRoot = async (epoch, rootHex, total) => ref(await rpc.send(key, [memo(`${TAG}:root:${epoch}:${rootHex}:${total}`)]));

  async function pay(epoch, wallet, amount, destination) {
    if (await tokens(treasury) < amount) throw Object.assign(new Error('the treasury cannot cover this payout right now'), { status: 503 });
    const w = S.pk(wallet);
    return ref(await rpc.send(key, [S.token.createAta(key.pub, w, mintKey), transfer(treasury, S.ataOf(w, mintKey), key.pub, amount), memo(`${TAG}:claim:${epoch}`)]));
  }

  // Test networks only: mint test tokens into the treasury on behalf of an app.
  const deposit = async (owner, appId, amount) => ref(await rpc.send(key, [S.token.createAta(key.pub, key.pub, mintKey), S.token.mintTo(mintKey, treasury, key.pub, amount), memo(`${TAG}:deposit:${appId}`)]));

  // Real networks: an unsigned transfer from the owner's wallet to the treasury, for their wallet app to sign and send.
  async function depositMessage(owner, appId, amount) {
    const o = S.pk(owner);
    return S.compile(o, [transfer(S.ataOf(o, mintKey), treasury, o, amount), memo(`${TAG}:deposit:${appId}`)], await rpc.blockhash()).message;   // raw message bytes
  }

  // Return unused vault balance to the app owner's wallet.
  async function refund(owner, appId, amount) {
    if (await tokens(treasury) < amount) throw Object.assign(new Error('the treasury cannot cover this withdrawal right now'), { status: 503 });
    const o = S.pk(owner);
    return ref(await rpc.send(key, [S.token.createAta(key.pub, o, mintKey), transfer(treasury, S.ataOf(o, mintKey), key.pub, amount), memo(`${TAG}:withdraw:${appId}`)]));
  }

  // Confirmed transfers into the treasury since `until` (the last signature already processed), oldest
  // first, however many there are. `seen(sig)` lets the caller skip ones it has recorded. Returns the
  // new position: the last signature handled in order, so nothing is skipped if the node is briefly behind.
  async function findDeposits(seen, until) {
    const sigs = [];
    let before;
    for (let page = 0; page < 100; page++) {
      const opts = { limit: 1000, commitment: 'confirmed' };
      if (before) opts.before = before;
      if (until) opts.until = until;
      const batch = await rpc.call('getSignaturesForAddress', [b58enc(treasury), opts]);
      sigs.push(...batch);
      if (batch.length < 1000) break;
      before = batch[batch.length - 1].signature;
    }
    const deposits = [];
    let cursor = until || null;
    for (const s of sigs.reverse()) {
      if (!s.err && !seen(s.signature)) {
        const tx = await rpc.call('getTransaction', [s.signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
        if (!tx) break;   // listed but not yet readable: stop here and pick it up on the next scan
        if (!tx.meta?.err) {
          const idx = tx.transaction.message.accountKeys.findIndex((k) => (k.pubkey || k) === b58enc(treasury));
          const bal = (list) => Number((list || []).find((b) => b.accountIndex === idx && b.mint === b58enc(mintKey))?.uiTokenAmount.amount || 0);
          const text = tx.transaction.message.instructions.map((i) => (i.program === 'spl-memo' ? i.parsed : '')).find((t) => typeof t === 'string' && t.startsWith(`${TAG}:deposit:`));
          const appId = (text?.match(/^remetra:v1:deposit:([0-9a-f]{16})$/) || [])[1] || null;
          deposits.push({ sig: s.signature, appId, amount: idx < 0 ? 0 : bal(tx.meta.postTokenBalances) - bal(tx.meta.preTokenBalances) });
        }
      }
      cursor = s.signature;
    }
    return { deposits, cursor };
  }

  const read = { tokens: (wallet) => tokens(S.ataOf(S.pk(wallet), mintKey)), treasury: () => tokens(treasury),
    sol: async () => (await rpc.call('getBalance', [key.address, { commitment: 'confirmed' }])).value };   // lamports left for fees
  return { name: label, async: true, custody: 'treasury', rpcUrl: url, postRoot, pay, deposit: faucet ? deposit : undefined, depositMessage, findDeposits, refund, read, address: key.address, treasury: b58enc(treasury) };
}

module.exports = { adapter, MEMO };
