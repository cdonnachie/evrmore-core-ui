'use strict';
// Run with: node --test
//
// The server's pure parts. Everything that talks to the node is left to a real node; what is
// worth testing here is the judgement calls, above all reading an index probe's answer.
//
// The strings below are Evrmore Core's own, from src/rpc/rawtransaction.cpp, src/rpc/misc.cpp
// and src/rpc/assets.cpp. Each index refuses differently, which is why there is a reader per
// index rather than one rule for all four.
const test = require('node:test');
const assert = require('node:assert');
const {
  readTxIndex, readAddressIndex, readAssetIndex, readSpentIndex,
  throwIfWarmingUp, indexesTtl, cached, classifyFetchError, peerNetwork, splitUnits,
  encryptionOf, addressList,
} = require('./server.js');
const { qrMatrix } = require('./public/qr.js');

test('encryption state: never encrypted, locked, unlocked, and an unlock that ran out', () => {
  assert.deepEqual(encryptionOf({ walletname: 'wallet.dat' }), { encryption: 'none', unlockedUntil: null });
  assert.deepEqual(encryptionOf({ unlocked_until: 0 }), { encryption: 'locked', unlockedUntil: null });
  const later = Math.floor(Date.now() / 1000) + 600;
  assert.deepEqual(encryptionOf({ unlocked_until: later }), { encryption: 'unlocked', unlockedUntil: later });
  // The node keeps the old time until its relock timer has run
  assert.equal(encryptionOf({ unlocked_until: Math.floor(Date.now() / 1000) - 5 }).encryption, 'locked');
});

test('addresses: given out ones held or not, change only while it holds, most held first', () => {
  const list = addressList(
    [{ address: 'A', amount: 0 }, { address: 'B', amount: 5 }],
    [{ address: 'B', amount: 2 }, { address: 'B', amount: 1.5 }, { address: 'C', amount: 10 }],
    [],
  );
  assert.deepEqual(list, [
    { address: 'C', evr: 10, maturing: 0 }, { address: 'B', evr: 3.5, maturing: 0 }, { address: 'A', evr: 0, maturing: 0 },
  ]);
});

test('addresses: mined coins still maturing count by address, other categories do not', () => {
  const list = addressList(
    [{ address: 'A', amount: 0 }],
    [],
    [
      { category: 'immature', address: 'M', amount: 1250.1 },
      { category: 'immature', address: 'M', amount: 1250.1 },
      { category: 'generate', address: 'M', amount: 1250.1 },  // mature: in listunspent instead
      { category: 'orphan', address: 'O', amount: 1250.1 },
      { category: 'receive', address: 'A', amount: 3 },
    ],
  );
  assert.deepEqual(list, [{ address: 'M', evr: 0, maturing: 2500.2 }, { address: 'A', evr: 0, maturing: 0 }]);
});

test('QR: an address fits version 3, and the function patterns are where they belong', () => {
  const m = qrMatrix('EH9uVaqWRxHuzJbroqzX18yxmeW8XVJyV9');
  assert.equal(m.length, 29);
  // Finder corners dark, the ring inside them light, the dark module beside the lower finder
  for (const [x, y] of [[0, 0], [28, 0], [0, 28]]) assert.equal(m[y][x], true);
  assert.equal(m[1][1], false);
  assert.equal(m[m.length - 8][8], true);
  assert.throws(() => qrMatrix('w'.repeat(181)));
});

test('txindex is told apart by the message naming the switch', () => {
  // With the index on, the made-up transaction is simply not there.
  assert.equal(readTxIndex({ ok: false, message: 'No such mempool or blockchain transaction' }).state, 'available');
  // Without it, the message says which switch to use -- and also begins "No such", so the
  // order the two are checked in matters.
  const off = readTxIndex({
    ok: false,
    message: 'No such mempool transaction. Use -txindex to enable blockchain transaction queries',
  });
  assert.equal(off.state, 'missing');
  assert.match(off.message, /-txindex/);
  assert.equal(readTxIndex({ ok: true, value: '0100' }).state, 'available');
  assert.equal(readTxIndex({ ok: false, message: 'Work queue depth exceeded' }).state, 'unknown');
});

test('addressindex refuses with the message the RPC actually returns', () => {
  assert.equal(readAddressIndex({ ok: true, value: [] }).state, 'available');
  // "address index not enabled" is written to debug.log by error() inside GetAddressIndex and
  // never reaches the caller. This is what getaddresstxids throws when the index is off.
  assert.equal(
    readAddressIndex({ ok: false, message: 'No information available for address' }).state,
    'missing',
  );
  assert.equal(readAddressIndex({ ok: false, message: 'Work queue depth exceeded' }).state, 'unknown');
});

test('assetindex refuses with a successful result, not an error', () => {
  // listaddressesbyasset returns this sentence as its result when -assetindex is off, before
  // it even checks its arguments. Treating a successful reply as proof the index is on would
  // get this exactly backwards.
  const off = readAssetIndex({
    ok: true,
    value: '_This rpc call is not functional unless -assetindex is enabled. To enable, please run the wallet with -assetindex, this will require a reindex to occur',
  });
  assert.equal(off.state, 'missing');
  assert.ok(!off.message.startsWith('_'), 'the leading underscore is not shown to a reader');
  assert.equal(readAssetIndex({ ok: true, value: {} }).state, 'available');
  assert.equal(readAssetIndex({ ok: true, value: { addr: 5 } }).state, 'available');
  assert.equal(readAssetIndex({ ok: false, message: 'Asset not deployed' }).state, 'unknown');
  // Any other string is not something to read as a yes.
  assert.equal(readAssetIndex({ ok: true, value: 'something else entirely' }).state, 'unknown');
  // Before assets are active, the call throws its own usage text. That is too early to ask,
  // not an index that answered badly.
  const tooEarly = readAssetIndex({
    ok: false,
    message: 'listaddressesbyasset "asset_name" (onlytotal) (count) (start)\n\nReturns a list of all address that own the given asset',
  });
  assert.equal(tooEarly.state, 'untested');
});

test('spentindex is only decidable against an outpoint known to be spent', () => {
  const outpoint = { txid: 'ab'.repeat(32), index: 1, height: 1_734_000 };
  assert.equal(readSpentIndex({ ok: true, value: { txid: 'cd'.repeat(32) } }, outpoint).state, 'available');
  // The same message means "off" only because the outpoint asked about is certainly spent,
  // so the verdict names the block that spends it and the reader can check the claim.
  const off = readSpentIndex({ ok: false, message: 'Unable to get spent info' }, outpoint);
  assert.equal(off.state, 'missing');
  assert.match(off.message, /spent in block 1734000/);
  // With nothing known-spent to ask about, that message decides nothing.
  assert.equal(readSpentIndex({ ok: false, message: 'Unable to get spent info' }, null).state, 'unknown');
});

test('a peer’s network is derived when the node is too old to report it', () => {
  assert.equal(peerNetwork({ network: 'cjdns', addr: '1.2.3.4:8820' }), 'cjdns', 'what the node says wins');
  assert.equal(peerNetwork({ addr: 'abcdefghij234567.onion:8820' }), 'onion');
  assert.equal(peerNetwork({ addr: '[2a01:4f8::1]:8820' }), 'ipv6');
  assert.equal(peerNetwork({ addr: '203.0.113.9:8820' }), 'ipv4');
  assert.equal(peerNetwork({}), 'ipv4', 'no address at all does not throw');
});

test('widget numbers carry their own unit', () => {
  assert.deepEqual(splitUnits(0, ['B', 'kB'], 1000), { text: '0', subtext: 'B' });
  assert.deepEqual(splitUnits(999, ['B', 'kB'], 1000), { text: '999', subtext: 'B' });
  assert.deepEqual(splitUnits(1500, ['B', 'kB', 'MB'], 1000), { text: '1.5', subtext: 'kB' });
  // Three figures or more lose the decimal rather than overflow the tile
  assert.deepEqual(splitUnits(250_000, ['B', 'kB', 'MB'], 1000), { text: '250', subtext: 'kB' });
});

test('a node still starting is not read as four broken indexes', () => {
  // The warmup check runs per call, so every entry in a batch carries its own -28 and the
  // batch itself succeeds. Reading those as verdicts is what showed all four as unreadable
  // for five minutes after a restart.
  const warming = { ok: false, code: -28, message: 'Loading block index...' };
  assert.throws(
    () => throwIfWarmingUp([{ ok: true, value: 1 }, warming]),
    (e) => e.code === -28 && /Loading block index/.test(e.message),
  );
  // An ordinary refusal is the probe's answer and must still get through.
  assert.doesNotThrow(() => throwIfWarmingUp([{ ok: false, code: -5, message: 'No such mempool transaction' }]));
});

test('an undecided reading is not kept, a decided one is', () => {
  const settled = (states) => ({ indexes: states.map((state) => ({ state })) });
  assert.equal(indexesTtl(settled(['available', 'available', 'available', 'available'])), 300000);
  assert.equal(indexesTtl(settled(['available', 'missing', 'available', 'available'])), 300000);
  // Nothing to test against is not a fault, and re-walking the chain to find that out again
  // every few seconds would cost far more than the answer is worth.
  assert.equal(indexesTtl(settled(['available', 'available', 'untested', 'available'])), 300000);
  assert.equal(indexesTtl(settled(['available', 'available', 'available', 'unknown'])), 15000);
});

test('a cache round is shared, and its lifetime can depend on the result', async () => {
  let calls = 0;
  const once = cached(async () => ({ n: ++calls, ttl: 0 }), (v) => v.ttl);
  const [a, b] = await Promise.all([once(), once()]);
  assert.equal(calls, 1, 'two callers in the same round share one call');
  assert.equal(a.n, b.n);
  await once();
  assert.equal(calls, 2, 'a zero lifetime is asked again');

  let fails = 0;
  const failing = cached(async () => { fails++; throw new Error('nope'); }, () => 300000);
  await assert.rejects(failing());
  await assert.rejects(failing());
  assert.equal(fails, 2, 'a failure is never kept');
});

test('a node too busy to answer is not called absent', () => {
  // AbortSignal.timeout rejects with a TimeoutError; undici may pass it on directly or wrap it
  // as the cause of its own error. Either way the node is there, just not answering.
  const direct = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  assert.equal(classifyFetchError(direct).code, 'busy');
  const wrapped = Object.assign(new TypeError('fetch failed'), { cause: direct });
  assert.equal(classifyFetchError(wrapped).code, 'busy');
  assert.match(classifyFetchError(direct).message, /verifying blocks/);
  // Nothing listening on the port is a different thing and keeps the old wording.
  const refused = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { name: 'Error' }),
  });
  assert.equal(classifyFetchError(refused).code, 'unreachable');
  assert.equal(classifyFetchError(undefined).code, 'unreachable');
});
