import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readNetworks } from './networks.ts';

const own = 'https://soroban-testnet.stellar.org';

test('only has the deployment network by default', () => {
  assert.deepEqual([...readNetworks('testnet', own, {}).keys()], ['testnet']);
});

test('adds another network when its URL is set', () => {
  const env = { SOROBAN_RPC_URL_MAINNET: 'https://mainnet.sorobanrpc.com' };
  assert.equal(readNetworks('testnet', own, env).get('mainnet'), env.SOROBAN_RPC_URL_MAINNET);
});

test('refuses a URL for the wrong network', () => {
  assert.throws(() => readNetworks('testnet', own, { SOROBAN_RPC_URL_MAINNET: own }));
});
