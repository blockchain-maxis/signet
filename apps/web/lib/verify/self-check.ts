/**
 * The "Check this yourself" steps on `/verify/{address}` (#1170): how to reach
 * the same facts without taking Signet's word for them.
 *
 * Pure: no env and no network.
 */

import { rederiveCommands } from '../contract-provenance.ts';

export const VERIFIER_GUIDE_URL =
  'https://github.com/blockchain-maxis/signet/blob/main/apps/verifier/README.md';

export interface SelfCheckAttestation {
  signed: boolean;
  method: string;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string | null;
}

export interface SelfCheckInput {
  /** The contract ID, or null on a wasm-hash page. */
  address: string | null;
  /** The checked contract's network. */
  network: string;
  wasmHash: string | null;
  /** The attestation registry, which can sit on another network. */
  registry: { contractId: string; network: string } | null;
  attestations: readonly SelfCheckAttestation[];
}

export interface SelfCheckStep {
  title: string;
  commands: string[];
  facts: { label: string; value: string }[];
  link: { href: string; label: string } | null;
}

export function buildSelfCheck(input: SelfCheckInput): SelfCheckStep[] {
  const { address, network, wasmHash, registry, attestations } = input;
  const steps: SelfCheckStep[] = [];

  if (address) {
    const [fetch, hash] = rederiveCommands(address, network, wasmHash ?? '');
    steps.push({
      title: 'Fetch the live code and hash it',
      commands: [fetch!, wasmHash ? hash! : 'sha256sum contract.wasm'],
      facts: [],
      link: null,
    });
  }

  if (registry && wasmHash) {
    steps.push({
      title: 'Read the signed results from the registry',
      commands: [
        `stellar contract invoke --id ${registry.contractId} --network ${registry.network} --source-account <your-key> --send=no -- get --wasm_hash ${wasmHash}`,
      ],
      facts: [],
      link: null,
    });
  }

  const rebuild = attestations.find((a) => a.signed && a.method === 'Sep58Rebuild');
  if (rebuild) {
    const facts = [
      { label: 'source_uri', value: rebuild.sourceUri },
      { label: 'source_sha256', value: rebuild.sourceSha256 },
      { label: 'build_image', value: rebuild.buildImage },
    ].filter((f): f is { label: string; value: string } => Boolean(f.value));
    steps.push({
      title: 'Rebuild it from the signed inputs',
      commands: [],
      facts,
      link: { href: VERIFIER_GUIDE_URL, label: 'How a verifier rebuilds' },
    });
  }

  return steps;
}
