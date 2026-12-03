'use strict';
// Run with: node --test
//
// The server's pure parts. Everything that talks to the node is left to a real node; what is
// worth testing here is the judgement calls, above all reading an index probe's answer.
const test = require('node:test');
const assert = require('node:assert');
const { indexVerdict, peerNetwork, splitUnits } = require('./server.js');

test('an index that answers is available, whatever it answers', () => {
  assert.deepEqual(indexVerdict('addressindex', { ok: true, value: [] }),
    { name: 'addressindex', state: 'available', message: null });
  // The probe asks for something that cannot exist: being told so proves the index replied.
  for (const said of [
    'No such mempool or blockchain transaction.',
    'Asset not found',
    "Asset doesn't exist",
  ]) {
    assert.equal(indexVerdict('txindex', { ok: false, message: said }).state, 'available', said);
  }
});

test('an index that is switched off says so in its own words', () => {
  for (const said of [
    'Address index not enabled',
    'Spent index not enabled',
    'No such mempool transaction. Use -txindex to enable blockchain transaction queries.',
    'Asset index not enabled. Use -assetindex',
  ]) {
    const v = indexVerdict('spentindex', { ok: false, message: said });
    assert.equal(v.state, 'missing', said);
    assert.equal(v.message, said, 'the node’s own message is kept');
  }
});

test('anything else is unknown rather than guessed at', () => {
  const v = indexVerdict('assetindex', { ok: false, message: 'Work queue depth exceeded' });
  assert.equal(v.state, 'unknown');
  assert.equal(v.message, 'Work queue depth exceeded');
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
