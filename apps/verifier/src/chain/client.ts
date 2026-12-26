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
  xdr,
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

/**
 * The registry error a transaction that failed on-chain reports, or null. The
 * result only says the call trapped; the code is in the diagnostic events,
 * which the RPC returns by themselves or inside the result meta.
 */
export function contractErrorOfFailure(
  failed: Pick<rpc.Api.GetFailedTransactionResponse, 'resultMetaXdr' | 'diagnosticEventsXdr'>,
): ContractError | null {
  const meta = failed.resultMetaXdr;
  const inMeta =
    meta?.switch() === 4
      ? meta.v4().diagnosticEvents()
      : meta?.switch() === 3
        ? (meta.v3().sorobanMeta()?.diagnosticEvents() ?? [])
        : [];
  for (const diagnostic of [...(failed.diagnosticEventsXdr ?? []), ...inMeta]) {
    const body = diagnostic.event().body().v0();
    for (const value of [...body.topics(), body.data()]) {
      if (value.switch().value !== xdr.ScValType.scvError().value) continue;
      const error = value.error();
      if (error.switch().value !== xdr.ScErrorType.sceContract().value) continue;
      const known = contractErrorOf(`Error(Contract, #${error.contractCode()})`);
      if (known) return known;
    }
  }
  return null;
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
    // A refusal shows in the simulation, before anything is signed. Its code is
    // read from the simulation: the SDK's own message for a contract error is
    // the error's doc comment, which this contract's errors do not have.
    if (tx.simulation && rpc.Api.isSimulationError(tx.simulation)) {
      const { error } = tx.simulation;
      throw contractErrorOf(error) ?? new Error(error);
    }
    const sent = await tx.signAndSend();
    const final = sent.getTransactionResponse;
    if (final?.status === 'FAILED') {
      throw contractErrorOfFailure(final) ?? new Error('transaction FAILED');
    }
    if (final?.status !== 'SUCCESS') throw new Error('transaction not confirmed');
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
