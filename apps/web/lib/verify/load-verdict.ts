/**
 * In-process data loader for `/verify/[address]` (#1163).
 *
 * Joins #1162's `contractProvenance` loader (contract ID -> deployer + live
 * wasm hash + network) with #1161's `getVerification` aggregator, without
 * making HTTP loopback requests.
 */

import type { Network } from '@signet/types';
import { STELLAR_NETWORK } from '../network.ts';
import { contractProvenance, type ProvenanceDeps } from '../api/v1/provenance.ts';
import { getVerification, type VerifyResult } from '../verification/verify.ts';
import {
  buildUnavailableModel,
  buildVerdictModel,
  type VerdictViewModel,
} from './verdict-model.ts';

export const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
export const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

export type ContractProvenanceData = Awaited<ReturnType<typeof contractProvenance>>;

export interface LoadedVerdictData {
  kind: 'contract' | 'wasm-hash';
  address: string;
  wasmHash: string | null;
  network: string;
  provenance: ContractProvenanceData;
  verification: VerifyResult | null;
  model: VerdictViewModel;
}

export type VerdictLookupResult = { kind: 'invalid' } | LoadedVerdictData;

export interface VerdictLoaderDeps {
  provenanceDeps?: ProvenanceDeps;
  getVerification?: (wasmHash: string) => Promise<VerifyResult>;
  defaultNetwork?: Network;
  /** The other networks this site can read, each with its own provenance reads. */
  otherNetworks?: () => Promise<{ network: Network; deps: ProvenanceDeps }[]>;
}

/**
 * The networks besides this site's own: one per `SOROBAN_RPC_URL_<NETWORK>`
 * that is set. The indexer's rows belong to the site's network, so here the
 * live instance is all there is to read.
 */
async function otherReadNetworks(
  own: Network,
): Promise<{ network: Network; deps: ProvenanceDeps }[]> {
  if (own !== 'testnet' && own !== 'mainnet') return [];
  const { readNetworks } = await import('../networks.ts');
  const { SOROBAN_RPC_URL } = await import('../chain.ts');
  const { loadLiveInstanceFrom } = await import('../server/contract-header-source.ts');
  return [...readNetworks(own, SOROBAN_RPC_URL)]
    .filter(([network]) => network !== own)
    .map(([network, rpcUrl]) => ({
      network,
      deps: {
        findContract: async () => null,
        lookupHandle: async () => null,
        liveWasmHash: async (address: string) =>
          (await loadLiveInstanceFrom(rpcUrl)(address, network)).wasmHash,
      },
    }));
}

function defaultProvenanceDeps(network: Network): ProvenanceDeps {
  return {
    async findContract(address) {
      if (!process.env.DATABASE_URL) return null;
      try {
        const { prisma } = await import('@signet/db');
        const row = await prisma.contract.findUnique({
          where: { address },
          select: {
            deployerPubkey: true,
            deployTxHash: true,
            deployedAt: true,
            wasmHash: true,
            network: true,
          },
        });
        if (!row) return null;
        return {
          deployerPubkey: row.deployerPubkey,
          deployTxHash: row.deployTxHash,
          deployedAt: row.deployedAt,
          wasmHash: row.wasmHash,
          network: row.network,
        };
      } catch {
        return null;
      }
    },
    async lookupHandle(wallet) {
      if (!process.env.DATABASE_URL) return null;
      try {
        const { prisma } = await import('@signet/db');
        const row = await prisma.wallet.findUnique({
          where: { pubkey: wallet },
          select: { profile: { select: { handle: true } } },
        });
        return row?.profile?.handle ?? null;
      } catch {
        return null;
      }
    },
    async liveWasmHash(address) {
      const { loadLiveInstance } = await import('../server/contract-header-source.ts');
      const live = await loadLiveInstance(address, network);
      return live.wasmHash;
    },
  };
}

export async function loadVerdictData(
  address: string,
  deps: VerdictLoaderDeps = {},
): Promise<VerdictLookupResult> {
  const isContract = CONTRACT_ID_RE.test(address);
  const isHash = WASM_HASH_RE.test(address);
  if (!isContract && !isHash) {
    return { kind: 'invalid' };
  }

  const defaultNetwork = deps.defaultNetwork ?? (STELLAR_NETWORK as Network);
  const verify = deps.getVerification ?? ((hash: string) => getVerification(hash));

  if (isHash) {
    const normalizedHash = address.toLowerCase();
    const verification = await verify(normalizedHash);
    const network = verification.data.registry?.network ?? defaultNetwork;
    const model =
      verification.ok && verification.data.registry
        ? buildVerdictModel(verification.data, { network, currentWasmHash: normalizedHash })
        : buildUnavailableModel(normalizedHash);

    return {
      kind: 'wasm-hash',
      address: normalizedHash,
      wasmHash: normalizedHash,
      network,
      provenance: null,
      verification,
      model,
    };
  }

  let provenance = await contractProvenance(
    address,
    deps.provenanceDeps ?? defaultProvenanceDeps(defaultNetwork),
  );
  if (!provenance) {
    // Not on this site's network. The same address on another one is that contract.
    const others = await (deps.otherNetworks ?? (() => otherReadNetworks(defaultNetwork)))();
    for (const other of others) {
      const found = await contractProvenance(address, other.deps);
      if (!found) continue;
      provenance = { ...found, network: other.network };
      break;
    }
  }
  const wasmHash = provenance?.wasmHash ? provenance.wasmHash.toLowerCase() : null;
  const verification = wasmHash ? await verify(wasmHash) : null;
  const network = provenance?.network ?? verification?.data.registry?.network ?? defaultNetwork;

  const model =
    verification?.ok && verification.data.registry
      ? buildVerdictModel(verification.data, {
          network,
          currentWasmHash: wasmHash,
        })
      : { ...buildUnavailableModel(wasmHash), network };

  return {
    kind: 'contract',
    address,
    wasmHash,
    network,
    provenance,
    verification,
    model,
  };
}
