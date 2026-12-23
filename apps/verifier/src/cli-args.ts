import { parseArgs } from 'node:util';

export type Command =
  | { command: 'verify'; target: string; network: 'testnet' | 'mainnet'; json: boolean }
  | { command: 'run' }
  | { command: 'seed'; file: string };

export const USAGE = `signet-verifier verify <C…|wasm-hash> [--network testnet|mainnet] [--json]
signet-verifier run
signet-verifier seed <file>`;

export function parseCommand(argv: string[]): Command {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      network: { type: 'string', default: 'testnet' },
      json: { type: 'boolean', default: false },
    },
  });
  const [command, argument, extra] = positionals;
  if (extra !== undefined) throw new Error(USAGE);
  if (command === 'run' && argument === undefined) return { command };
  if (command === 'seed' && argument) return { command, file: argument };
  if (command === 'verify' && argument) {
    if (!/^(C[A-Z2-7]{55}|[0-9a-f]{64})$/.test(argument)) {
      throw new Error('Give a contract ID (C…) or a 64-character wasm hash.');
    }
    const { network } = values;
    if (network !== 'testnet' && network !== 'mainnet')
      throw new Error(`Unknown network: ${network}`);
    return { command, target: argument, network, json: values.json };
  }
  throw new Error(USAGE);
}
