/**
 * Keep-alive helpers for the `attestation-registry` contract (#1231).
 *
 * DRAFT NOTE: Depends on #1224 (`keepalive.yml` update), #1126 (`list`,
 * `list_verifiers`), and #1132 (TTL constants & `DataKey` variants).
 * Wire into `scripts/keepalive-contract.mjs` (`--contract attestation-registry`)
 * and `.github/workflows/keepalive.yml` once those merge.
 */

import { readFileSync } from 'node:fs';

export const DEFAULT_FOOTPRINT_BATCH_SIZE = 40;
/** The registry's `MAX_PAGE`. */
export const VERIFIER_PAGE_SIZE = 7;

export function buildAttestationKeyDescriptors(input) {
  const keys = [{ variant: 'Instance', args: [] }];

  for (let i = 0; i < input.verifiers.length; i++) {
    keys.push({ variant: 'VerifierAt', args: [i] });
    keys.push({ variant: 'Verifier', args: [input.verifiers[i]] });
  }

  for (const hash of input.hashes) {
    keys.push({ variant: 'Index', args: [hash] });
    const recs = input.recordsByHash[hash] ?? [];
    for (const r of recs) {
      keys.push({ variant: 'Record', args: [hash, r.verifier, r.method] });
    }
  }

  return keys;
}

export function splitFootprintBatches(keys, batchSize = DEFAULT_FOOTPRINT_BATCH_SIZE) {
  if (batchSize < 1) throw new RangeError('batchSize must be >= 1');
  const batches = [];
  for (let i = 0; i < keys.length; i += batchSize) {
    batches.push(keys.slice(i, i + batchSize));
  }
  return batches;
}

export function readHashesFile(filePath) {
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line && !line.startsWith('#'));
}

export async function pageAllVerifiers(fetchPage, pageSize = VERIFIER_PAGE_SIZE) {
  const all = [];
  let start = 0;
  while (true) {
    const page = await fetchPage(start, pageSize);
    if (!page || page.length === 0) break;
    all.push(...page);
    if (page.length < pageSize) break;
    start += page.length;
  }
  return all;
}
