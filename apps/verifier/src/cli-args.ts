import { parseArgs } from 'node:util';

import { parseSubmission, type Submission } from './tiers/out-of-band';

export type Command =
  | { command: 'verify'; target: string; network: 'testnet' | 'mainnet'; json: boolean }
  | { command: 'run' }
  | { command: 'register' }
  | { command: 'seed'; file: string }
  | { command: 'submit'; submission: Submission; server: string };

export const USAGE = `signet-verifier verify <C…|wasm-hash> [--network testnet|mainnet] [--json]
signet-verifier run
signet-verifier register
signet-verifier seed <file>
signet-verifier submit --wasm-hash <hex> (--archive-uri <https URL> --sha256 <hex> | --repo github:<owner>/<repo> --commit <40-hex>)
    --image <ref> [--bldopt=--optimize …] [--bldarg=<arg> …] [--server <url>]`;

export function parseCommand(argv: string[]): Command {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      network: { type: 'string', default: 'testnet' },
      json: { type: 'boolean', default: false },
      'wasm-hash': { type: 'string' },
      'archive-uri': { type: 'string' },
      sha256: { type: 'string' },
      repo: { type: 'string' },
      commit: { type: 'string' },
      image: { type: 'string' },
      bldopt: { type: 'string', multiple: true },
      bldarg: { type: 'string', multiple: true },
      server: { type: 'string', default: 'http://127.0.0.1:8080' },
    },
  });
  const [command, argument, extra] = positionals;
  if (extra !== undefined) throw new Error(USAGE);
  if (command === 'run' && argument === undefined) return { command };
  if (command === 'register' && argument === undefined) return { command };
  if (command === 'seed' && argument) return { command, file: argument };
  if (command === 'submit' && argument === undefined) return parseSubmit(values);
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

/**
 * `submit` (#1153): a submission for a contract that predates SEP-58. Flags
 * that start with `--` are given as `--bldopt=--optimize`, so they are not
 * read as options of this command.
 */
function parseSubmit(values: {
  'wasm-hash'?: string;
  'archive-uri'?: string;
  sha256?: string;
  repo?: string;
  commit?: string;
  image?: string;
  bldopt?: string[];
  bldarg?: string[];
  server?: string;
}): Command {
  const archive = values['archive-uri'] !== undefined || values.sha256 !== undefined;
  const repo = values.repo !== undefined || values.commit !== undefined;
  if (archive === repo) {
    throw new Error('Give either --archive-uri with --sha256, or --repo with --commit.');
  }
  const parsed = parseSubmission({
    wasmHash: values['wasm-hash'],
    source: archive
      ? { archiveUri: values['archive-uri'], sha256: values.sha256 }
      : { repo: values.repo, commit: values.commit },
    build: {
      image: values.image,
      bldopt: values.bldopt ?? [],
      ...(values.bldarg ? { bldarg: values.bldarg } : {}),
    },
  });
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'));
  return { command: 'submit', submission: parsed.value, server: values.server ?? '' };
}
