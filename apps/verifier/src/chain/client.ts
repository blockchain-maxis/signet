/**
 * The registry calls the verifier makes, through the generated client (#1128).
 * Kept behind an interface so tests need no RPC.
 */

import { Buffer } from 'node:buffer';
import { Client, Errors, type Attestation } from '@signet/attestation-registry-client';
import { networkPassphrase } from '@signet/types';
import {
  Account,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';

import type { VerifierConfig } from '../config.js';

export interface VerifierRegistration {
  handle: string;
  registeredLedger: number;
  suspended: boolean;
}

export interface SubmittedTx {
  txHash: string;
  ledger: number;
}

export interface RegistryChain {
  getVerifier(address: string): Promise<VerifierRegistration | null>;
  identityRegistry(): Promise<string>;
  resolve(identityRegistryId: string, handle: string): Promise<string | null>;
  registerVerifier(address: string, handle: string): Promise<SubmittedTx>;
  getBy(
    wasmHash: string,
    verifier: string,
    method: Attestation['method']['tag'],
  ): Promise<Attestation | null>;
  attest(verifier: string, att: Attestation): Promise<SubmittedTx>;
}

/** A contract refusal, by its code in the registry's error table. */
export class ContractError extends Error {
  constructor(
    readonly code: number,
    readonly errorName: string,
  ) {
    super(`contract error ${code}: ${errorName}`);
  }
}

/** The registry error an SDK failure names, or null when it is something else. */
export function contractErrorOf(err: unknown): ContractError | null {
  if (err instanceof ContractError) return err;
  const text = err instanceof Error ? err.message : String(err);
  const table = Errors as Record<number, { message: string }>;
  const byCode = /Error\(Contract, #(\d+)\)/.exec(text);
  const code = byCode
    ? Number(byCode[1])
    : Number(Object.keys(table).find((k) => table[Number(k)]!.message === text) ?? NaN);
  const entry = table[code];
  return entry ? new ContractError(code, entry.message) : null;
}

export function createRegistryChain(config: VerifierConfig): RegistryChain {
  const passphrase = networkPassphrase(config.registryNetwork);
  const allowHttp = config.registryRpcUrl.startsWith('http://');
  const signer = config.signer;
  const client = new Client({
    contractId: config.attestationRegistryId,
    networkPassphrase: passphrase,
    rpcUrl: config.registryRpcUrl,
    allowHttp,
    publicKey: signer?.publicKey,
    ...(signer && {
      signTransaction: async (xdr: string) => {
        const tx = TransactionBuilder.fromXDR(xdr, passphrase);
        signer.signTransaction(tx);
        return { signedTxXdr: tx.toXDR(), signerAddress: signer.publicKey };
      },
    }),
  });

  async function send(build: () => Promise<any>): Promise<SubmittedTx> {
    const tx = await build();
    // A refusal shows in the simulation, before anything is signed.
    if (tx.result?.isErr?.()) {
      const { message } = tx.result.unwrapErr();
      throw contractErrorOf(message) ?? new Error(message);
    }
    const sent = await tx.signAndSend();
    const final = sent.getTransactionResponse;
    if (!final || final.status !== 'SUCCESS') {
      const detail = `transaction ${final?.status ?? 'not confirmed'}`;
      throw contractErrorOf(JSON.stringify(final?.resultMetaXdr ?? '')) ?? new Error(detail);
    }
    return { txHash: sent.sendTransactionResponse!.hash, ledger: final.ledger };
  }

  return {
    async getVerifier(address) {
      const { result } = await client.get_verifier({ verifier: address });
      return result
        ? {
            handle: result.handle,
            registeredLedger: result.registered_ledger,
            suspended: result.suspended,
          }
        : null;
    },
    async identityRegistry() {
      return (await client.identity_registry()).result.unwrap();
    },
    async resolve(identityRegistryId, handle) {
      const server = new rpc.Server(config.registryRpcUrl, { allowHttp });
      const tx = new TransactionBuilder(new Account(config.publicKey!, '0'), {
        fee: BASE_FEE,
        networkPassphrase: passphrase,
      })
        .addOperation(
          new Contract(identityRegistryId).call(
            'resolve',
            nativeToScVal(handle, { type: 'string' }),
          ),
        )
        .setTimeout(30)
        .build();
      const sim = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim) || !sim.result) {
        throw new Error('the identity registry could not be read');
      }
      const wallet: unknown = scValToNative(sim.result.retval);
      return typeof wallet === 'string' ? wallet : null;
    },
    registerVerifier: (verifier, handle) =>
      send(() => client.register_verifier({ verifier, handle })),
    async getBy(wasmHash, verifier, method) {
      const { result } = await client.get_by({
        wasm_hash: Buffer.from(wasmHash, 'hex'),
        verifier,
        method: { tag: method, values: undefined },
      });
      return result?.attestation ?? null;
    },
    attest: (verifier, att) => send(() => client.attest({ verifier, att })),
  };
}
