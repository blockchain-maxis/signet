import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { loadConfig } from './config.ts';

const REGISTRY = StrKey.encodeContract(Buffer.alloc(32, 7));
const MAINNET_RPC = 'https://rpc.example-mainnet-provider.com';

test('the defaults: testnet both ways, one rebuild at a time, dry-run', () => {
  const config = loadConfig({});
  assert.equal(config.sourceNetwork, 'testnet');
  assert.equal(config.sourceRpcUrl, 'https://soroban-testnet.stellar.org');
  assert.equal(config.registryNetwork, 'testnet');
  assert.equal(config.registryRpcUrl, 'https://soroban-testnet.stellar.org');
  assert.equal(config.attestationRegistryId, '');
  assert.equal(config.publicKey, null);
  assert.equal(config.signer, null);
  assert.equal(config.handle, '');
  assert.equal(config.concurrency, 1);
  assert.equal(config.rebuildTimeoutMs, 900_000);
  assert.equal(config.workDir, path.join(os.tmpdir(), 'signet-verifier'));
  assert.equal(config.archiveDir, path.join(os.tmpdir(), 'signet-verifier', 'archives'));
  assert.equal(config.maxArchiveBytes, 50 * 1024 * 1024);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.databaseUrl, null);
  assert.equal(config.indexerFeedIntervalMs, null);
  assert.equal(config.dryRun, true);
});

test('VERIFIER_DATABASE_URL enables the 10-minute indexer feed by default; 0 turns it off', () => {
  const withDb = loadConfig({ VERIFIER_DATABASE_URL: 'postgresql://u:p@localhost:5432/signet' });
  assert.equal(withDb.databaseUrl, 'postgresql://u:p@localhost:5432/signet');
  assert.equal(withDb.indexerFeedIntervalMs, 600_000);

  const disabled = loadConfig({
    VERIFIER_DATABASE_URL: 'postgresql://u:p@localhost:5432/signet',
    VERIFIER_INDEXER_FEED_MS: '0',
  });
  assert.equal(disabled.indexerFeedIntervalMs, null);

  assert.throws(
    () => loadConfig({ VERIFIER_INDEXER_FEED_MS: '-1' }),
    /Invalid VERIFIER_INDEXER_FEED_MS/,
  );
});

test('empty values count as unset, as a blank line in .env leaves them', () => {
  const config = loadConfig({
    VERIFIER_SOURCE_RPC_URL: '',
    VERIFIER_CONCURRENCY: '',
    VERIFIER_SECRET_KEY: '',
  });
  assert.equal(config.sourceRpcUrl, 'https://soroban-testnet.stellar.org');
  assert.equal(config.concurrency, 1);
  assert.equal(config.signer, null);
});

test('a mainnet source without VERIFIER_SOURCE_RPC_URL throws, naming the variable', () => {
  assert.throws(
    () => loadConfig({ VERIFIER_SOURCE_NETWORK: 'mainnet' }),
    /VERIFIER_SOURCE_RPC_URL is required/,
  );
});

test('a mainnet source pointed at a testnet host throws', () => {
  assert.throws(
    () =>
      loadConfig({
        VERIFIER_SOURCE_NETWORK: 'mainnet',
        VERIFIER_SOURCE_RPC_URL: 'https://soroban-testnet.stellar.org',
      }),
    /VERIFIER_SOURCE_NETWORK is "mainnet" but VERIFIER_SOURCE_RPC_URL .* points at Stellar testnet/,
  );
});

test('the demo setup: mainnet source, testnet registry', () => {
  const config = loadConfig({
    VERIFIER_SOURCE_NETWORK: 'pubnet',
    VERIFIER_SOURCE_RPC_URL: MAINNET_RPC,
  });
  assert.equal(config.sourceNetwork, 'mainnet');
  assert.equal(config.sourceRpcUrl, MAINNET_RPC);
  assert.equal(config.registryNetwork, 'testnet');
});

test('the registry pair is guarded too', () => {
  assert.throws(
    () => loadConfig({ VERIFIER_REGISTRY_NETWORK: 'mainnet' }),
    /VERIFIER_REGISTRY_NETWORK is "mainnet" but VERIFIER_REGISTRY_RPC_URL .* points at Stellar testnet/,
  );
  assert.throws(
    () => loadConfig({ VERIFIER_REGISTRY_RPC_URL: 'https://mainnet.sorobanrpc.com' }),
    /VERIFIER_REGISTRY_RPC_URL .* points at Stellar mainnet/,
  );
});

test('an invalid network name throws, naming the variable', () => {
  assert.throws(
    () => loadConfig({ VERIFIER_REGISTRY_NETWORK: 'moonnet' }),
    /Invalid VERIFIER_REGISTRY_NETWORK: "moonnet"/,
  );
});

test('a malformed ATTESTATION_REGISTRY_ID throws', () => {
  for (const bad of ['C123', Keypair.random().publicKey(), `${REGISTRY.slice(0, -1)}A`]) {
    assert.throws(
      () => loadConfig({ ATTESTATION_REGISTRY_ID: bad }),
      /Invalid ATTESTATION_REGISTRY_ID/,
      bad,
    );
  }
  assert.equal(loadConfig({ ATTESTATION_REGISTRY_ID: REGISTRY }).attestationRegistryId, REGISTRY);
});

test('a bad secret throws, and the message has no part of the input', () => {
  const real = Keypair.random().secret();
  const bad = [
    `${real.slice(0, -1)}${real.at(-1) === 'A' ? 'B' : 'A'}`,
    Keypair.random().publicKey(),
    'not-a-key',
  ];
  for (const secret of bad) {
    let message = '';
    try {
      loadConfig({ VERIFIER_SECRET_KEY: secret });
    } catch (err) {
      message = (err as Error).message;
    }
    assert.match(message, /VERIFIER_SECRET_KEY is not a valid Stellar secret key/);
    // No run of 6 or more characters from the input appears in the message.
    for (let i = 0; i + 6 <= secret.length; i++) {
      assert.ok(
        !message.includes(secret.slice(i, i + 6)),
        `message echoes "${secret.slice(i, i + 6)}"`,
      );
    }
  }
});

test('a valid secret: the config holds the public key and a signer, and serializes no S… key', () => {
  const kp = Keypair.random();
  const config = loadConfig({
    VERIFIER_SECRET_KEY: kp.secret(),
    ATTESTATION_REGISTRY_ID: REGISTRY,
  });
  assert.equal(config.publicKey, kp.publicKey());
  assert.equal(config.signer?.publicKey, kp.publicKey());
  assert.equal(config.dryRun, false);

  const json = JSON.stringify(config);
  assert.ok(!json.includes(kp.secret()), 'the secret is not serialized');
  assert.doesNotMatch(json, /S[A-Z2-7]{55}/, 'no S… StrKey in the serialized config');
  assert.ok(
    !Object.values(config).some((v) => v === kp.secret()),
    'no plain field holds the secret',
  );

  // The signer still signs with the right key.
  const data = Buffer.from('signet');
  assert.ok(kp.verify(data, config.signer!.sign(data)));
});

test('no secret: dryRun === true, even with a registry id', () => {
  assert.equal(loadConfig({ ATTESTATION_REGISTRY_ID: REGISTRY }).dryRun, true);
});

test('VERIFIER_DRY_RUN=true forces a dry run with a secret and a registry', () => {
  const env = { VERIFIER_SECRET_KEY: Keypair.random().secret(), ATTESTATION_REGISTRY_ID: REGISTRY };
  assert.equal(loadConfig({ ...env, VERIFIER_DRY_RUN: 'true' }).dryRun, true);
  assert.equal(loadConfig({ ...env, VERIFIER_DRY_RUN: 'false' }).dryRun, false);
  assert.throws(() => loadConfig({ VERIFIER_DRY_RUN: 'yes' }), /Invalid VERIFIER_DRY_RUN/);
});

test('bounded integers: concurrency 1-8, rebuild timeout at least 60 s', () => {
  assert.equal(loadConfig({ VERIFIER_CONCURRENCY: '8' }).concurrency, 8);
  for (const bad of ['0', '9', '1.5', 'many']) {
    assert.throws(
      () => loadConfig({ VERIFIER_CONCURRENCY: bad }),
      /Invalid VERIFIER_CONCURRENCY/,
      bad,
    );
  }
  assert.equal(loadConfig({ VERIFIER_REBUILD_TIMEOUT_MS: '60000' }).rebuildTimeoutMs, 60_000);
  assert.throws(() => loadConfig({ VERIFIER_REBUILD_TIMEOUT_MS: '59999' }), /at least 60000/);
});

test('handle, work dir and log level', () => {
  const config = loadConfig({
    VERIFIER_HANDLE: 'signet_verifier',
    VERIFIER_WORK_DIR: '/var/verifier',
    VERIFIER_LOG_LEVEL: 'debug',
  });
  assert.equal(config.handle, 'signet_verifier');
  assert.equal(config.workDir, '/var/verifier');
  assert.equal(config.logLevel, 'debug');
  assert.throws(() => loadConfig({ VERIFIER_HANDLE: 'Not A Handle' }), /Invalid VERIFIER_HANDLE/);
  assert.throws(() => loadConfig({ VERIFIER_LOG_LEVEL: 'loud' }), /Invalid VERIFIER_LOG_LEVEL/);
});
