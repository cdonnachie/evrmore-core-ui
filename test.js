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
const { readTxIndex, readAddressIndex, readAssetIndex, readSpentIndex, peerNetwork, splitUnits } = require('./server.js');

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

test('addressindex answers with an empty list or refuses by name', () => {
  assert.equal(readAddressIndex({ ok: true, value: [] }).state, 'available');
  assert.equal(readAddressIndex({ ok: false, message: 'Address index not enabled' }).state, 'missing');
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
