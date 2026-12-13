// Settlement adapter. The rest of the backend only talks to this interface, so the local
// test ledger below can be swapped for a real network adapter without touching core.js.
//
//   postRoot(epoch, rootHex, totalMicro) -> reference string   (anchor an epoch's payout root)
//   pay(epoch, wallet, amountMicro, destination, proof) -> reference string   (release a claim)
//
// LOCAL LEDGER: no chain is contacted and no real funds move. References are derived hashes.
const { sha256hex } = require('./lib');

const local = {
  name: 'local-test-ledger',
  postRoot: (epoch, root, total) => 'local:root:' + sha256hex(`${epoch}:${root}:${total}`).slice(0, 20),
  pay: (epoch, wallet, amount, destination) => `local:${destination}:` + sha256hex(`${epoch}:${wallet}:${amount}:${destination}`).slice(0, 20),
};

module.exports = { local };
