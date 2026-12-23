import { readFile } from 'node:fs/promises';

// Seed lists of contracts known to verify. The shape is described in seeds/schema.json.

export interface SeedEntry {
  contractId?: string;
  wasmHash?: string;
  label?: string;
  expect?: 'sep55' | 'sep58';
}

export interface SeedFile {
  version: 1;
  network: 'testnet' | 'mainnet';
  source: string;
  entries: SeedEntry[];
}

export function parseSeeds(data: unknown): SeedFile {
  const fail = (why: string): never => {
    throw new Error(`Invalid seed file: ${why}`);
  };
  const file = data as SeedFile;
  if (!file || file.version !== 1) fail('version must be 1');
  if (file.network !== 'testnet' && file.network !== 'mainnet') fail('unknown network');
  if (!file.source) fail('source is required');
  if (!Array.isArray(file.entries)) fail('entries must be an array');
  const seen = new Set<string>();
  file.entries.forEach((entry, i) => {
    const { contractId, wasmHash, expect } = entry;
    if (!contractId === !wasmHash) fail(`entry ${i} needs exactly one of contractId, wasmHash`);
    if (contractId && !/^C[A-Z2-7]{55}$/.test(contractId)) fail(`entry ${i}: bad contractId`);
    if (wasmHash && !/^[0-9a-f]{64}$/.test(wasmHash)) fail(`entry ${i}: bad wasmHash`);
    if (expect && expect !== 'sep55' && expect !== 'sep58') fail(`entry ${i}: bad expect`);
    const key = contractId ?? wasmHash!;
    if (seen.has(key)) fail(`entry ${i} repeats ${key}`);
    seen.add(key);
  });
  return file;
}

export async function loadSeeds(path: string): Promise<SeedFile> {
  return parseSeeds(JSON.parse(await readFile(path, 'utf8')));
}
