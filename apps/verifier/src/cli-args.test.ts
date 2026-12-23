import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCommand } from './cli-args';

test('parses the subcommands', () => {
  assert.deepEqual(parseCommand(['run']), { command: 'run' });
  assert.deepEqual(parseCommand(['seed', 'a.json']), { command: 'seed', file: 'a.json' });
  const hash = 'a'.repeat(64);
  assert.deepEqual(parseCommand(['verify', hash, '--json']), {
    command: 'verify',
    target: hash,
    network: 'testnet',
    json: true,
  });
});

test('rejects bad input', () => {
  for (const argv of [[], ['verify'], ['verify', 'G123'], ['run', 'x'], ['nope']]) {
    assert.throws(() => parseCommand(argv));
  }
});
