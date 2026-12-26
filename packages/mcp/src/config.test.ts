import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configFromEnv, DEFAULT_SIGNET_URL } from './config.ts';

test('asks the public deployment, with no key, unless told otherwise', () => {
  const defaults = { baseUrl: DEFAULT_SIGNET_URL, apiKey: undefined };
  assert.deepEqual(configFromEnv({}), defaults);
  assert.deepEqual(configFromEnv({ SIGNET_URL: '', SIGNET_API_KEY: '' }), defaults);
  assert.deepEqual(
    configFromEnv({ SIGNET_URL: 'http://localhost:3000', SIGNET_API_KEY: 'sgk_x' }),
    {
      baseUrl: 'http://localhost:3000',
      apiKey: 'sgk_x',
    },
  );
});

test('refuses a SIGNET_URL that is not an http(s) URL', () => {
  for (const url of ['signet.example', 'file:///etc']) {
    assert.throws(() => configFromEnv({ SIGNET_URL: url }), /SIGNET_URL must be an http/);
  }
});
