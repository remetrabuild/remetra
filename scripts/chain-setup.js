// One-time chain setup. Writes the config the server reads.
//
//   node scripts/chain-setup.js --mainnet [rpc-url]   LIVE: Solana mainnet, real USDC, no custom program.
//       Only needs the backend wallet to hold a little SOL for fees (about 0.05 SOL).
//       Writes backend/data/solana-mainnet.json; start the server with REMETRA_CHAIN=mainnet
//
//   node scripts/chain-setup.js --direct [rpc-url]    local validator, same no-program design, test USDC + faucet
//   node scripts/chain-setup.js [rpc-url]             local validator with the on-chain program (onchain/), test USDC + faucet
//       Both write backend/data/solana.json; start the server with REMETRA_CHAIN=solana
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const S = require('../backend/solana');
const { b58enc } = require('../backend/lib');

const args = process.argv.slice(2), MAINNET = args.includes('--mainnet'), DIRECT = MAINNET || args.includes('--direct');
const RPC = args.find((a) => /^https?:/.test(a)) || (MAINNET ? 'https://api.mainnet-beta.solana.com' : 'http://localhost:8899');
const DATA = path.join(__dirname, '..', 'backend', 'data');
const SOL = 1_000_000_000;
const USDC_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const GENESIS_MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const rpc = S.rpcClient(RPC);
  const genesis = await rpc.call('getGenesisHash');
  if (MAINNET !== (genesis === GENESIS_MAINNET)) throw new Error(MAINNET ? `${RPC} is not Solana mainnet` : `${RPC} is Solana mainnet; pass --mainnet if that is intended`);

  const keyfile = MAINNET ? 'solana-mainnet-backend-key.json' : 'solana-backend-key.json';
  const backend = S.loadOrCreateKeyfile(path.join(DATA, keyfile));   // pays fees, publishes roots; in direct mode it also holds the treasury
  const sol = async () => (await rpc.call('getBalance', [backend.address, { commitment: 'confirmed' }])).value;

  if (MAINNET) {
    if (await sol() < 0.01 * SOL) {
      console.log(`The backend wallet needs SOL for transaction fees.\n  Send about 0.05 SOL to: ${backend.address}\n  (current balance ${(await sol()) / SOL} SOL). Then run this command again.`);
      process.exit(2);
    }
  } else if (await sol() < SOL) {
    await rpc.call('requestAirdrop', [backend.address, 100 * SOL]);
    for (let i = 0; i < 40 && await sol() < SOL; i++) await new Promise((r) => setTimeout(r, 500));
  }
  const newTestMint = async () => {
    const m = S.keypairFromSeed(crypto.randomBytes(32));
    const rent = await rpc.call('getMinimumBalanceForRentExemption', [82]);
    await rpc.send(backend, [S.token.createAccount(backend.pub, m.pub, rent, 82, S.TOKEN), S.token.initMint(m.pub, backend.pub, 6)], [m]);
    return m.pub;
  };

  let out;
  if (DIRECT) {
    let mint;
    if (MAINNET) { mint = S.pk(USDC_MAINNET); if (!(await rpc.account(mint))) throw new Error('USDC mint not found'); }
    else mint = await newTestMint();
    const treasury = S.ataOf(backend.pub, mint);
    if (!(await rpc.account(treasury))) await rpc.send(backend, [S.token.createAta(backend.pub, backend.pub, mint)]);   // one-off, about 0.002 SOL
    out = { kind: 'direct', rpc: RPC, mint: b58enc(mint), keyfile, faucet: !MAINNET, label: MAINNET ? 'solana-mainnet' : 'solana-localnet' };
    console.log('treasury token account:', b58enc(treasury));
  } else {
    const admin = S.loadKeyfile(path.join(DATA, 'solana-admin.json'));   // the program's upgrade authority
    const programId = S.loadKeyfile(path.join(DATA, 'remetra-program-keypair.json')).pub;
    if (!(await rpc.account(programId))) throw new Error(`program ${b58enc(programId)} is not deployed at ${RPC}`);
    let mint;
    const existing = await rpc.account(S.program(programId, Buffer.alloc(32)).config);
    if (existing) {
      const c = S.decode.config(existing.data);
      if (!c.settler.equals(backend.pub)) throw new Error('the program is already initialized with a different settler key; reset the validator');
      mint = Buffer.from(c.mint);
      console.log('program already initialized; last epoch on chain:', c.lastEpoch);
    } else {
      mint = await newTestMint();
      await rpc.send(admin, [S.program(programId, mint).initialize(admin.pub, backend.pub)]);
      console.log('initialized program with a new test USDC mint');
    }
    out = { kind: 'program', rpc: RPC, programId: b58enc(programId), mint: b58enc(mint), keyfile, faucet: true, label: 'solana-localnet' };
  }
  fs.writeFileSync(path.join(DATA, MAINNET ? 'solana-mainnet.json' : 'solana.json'), JSON.stringify(out, null, 2));
  console.log(out, '\nbackend wallet', backend.address, 'balance', (await sol()) / SOL, 'SOL');
})().catch((e) => { console.error('chain setup failed:', e.message, e.logs ? '\n' + e.logs.join('\n') : ''); process.exit(1); });
