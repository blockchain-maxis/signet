/**
 * Resolve deployed contract WASM bytes by contract ID (`C…`) or 64-hex hash (#1140).
 *
 * Uses `@signet/spec/fetch` (`fetchWasmHash` and `fetchWasmByHash`) against the
 * verifier's **source** network so every tier starts from hash-checked bytes,
 * including modules without a `contractspecv0` section.
 */

import {
  ContractNotFound,
  InvalidWasm,
  MAX_WASM_BYTES,
  RpcUnavailable,
  WasmNotFound,
} from '@signet/spec';
import {
  fetchWasmByHash,
  fetchWasmHash,
  type FetchOptions,
  type SpecRpcServer,
} from '@signet/spec/fetch';
import type { Network } from '@signet/types';
import type { VerifierConfig } from './config.js';

export type WasmResolveOutcome =
  | {
      ok: true;
      wasmHash: string;
      bytes: Uint8Array;
      contractId?: string;
      network: Network;
    }
  | {
      ok: false;
      kind: 'stellar_asset';
      contractId: string;
      network: Network;
      transient: false;
    }
  | {
      ok: false;
      kind: 'not_found' | 'rpc_unavailable' | 'invalid_wasm' | 'invalid_input';
      message: string;
      transient: boolean;
    };

export type ResolveWasmConfig =
  | Pick<VerifierConfig, 'sourceNetwork' | 'sourceRpcUrl'>
  | { network: Network; rpcUrl: string };

export interface ResolveWasmOptions {
  server?: SpecRpcServer;
  signal?: AbortSignal;
  maxWasmBytes?: number;
  allowHttp?: boolean;
}

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const;

function hasWasmMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === WASM_MAGIC[0] &&
    bytes[1] === WASM_MAGIC[1] &&
    bytes[2] === WASM_MAGIC[2] &&
    bytes[3] === WASM_MAGIC[3]
  );
}

function toFetchOptions(
  config: ResolveWasmConfig,
  opts: ResolveWasmOptions = {},
): FetchOptions {
  const network = 'sourceNetwork' in config ? config.sourceNetwork : config.network;
  const rpcUrl = 'sourceRpcUrl' in config ? config.sourceRpcUrl : config.rpcUrl;
  return {
    network,
    rpcUrl,
    server: opts.server,
    signal: opts.signal,
    maxWasmBytes: opts.maxWasmBytes ?? MAX_WASM_BYTES,
    allowHttp: opts.allowHttp,
  };
}

export async function resolveWasm(
  input: string,
  config: ResolveWasmConfig,
  opts: ResolveWasmOptions = {},
): Promise<WasmResolveOutcome> {
  const trimmed = input.trim();
  const fetchOpts = toFetchOptions(config, opts);
  const maxBytes = fetchOpts.maxWasmBytes ?? MAX_WASM_BYTES;

  if (CONTRACT_ID_RE.test(trimmed)) {
    try {
      const instance = await fetchWasmHash(trimmed, fetchOpts);
      if (instance.type === 'stellar_asset') {
        return {
          ok: false,
          kind: 'stellar_asset',
          contractId: trimmed,
          network: fetchOpts.network,
          transient: false,
        };
      }
      const hash = instance.wasmHash.toLowerCase();
      const bytes = await fetchWasmByHash(hash, fetchOpts);
      if (bytes.byteLength > maxBytes || !hasWasmMagic(bytes)) {
        return {
          ok: false,
          kind: 'invalid_wasm',
          message: `Contract ${trimmed} bytecode is oversized or not a valid WASM module`,
          transient: false,
        };
      }
      return {
        ok: true,
        wasmHash: hash,
        bytes,
        contractId: trimmed,
        network: fetchOpts.network,
      };
    } catch (err) {
      return mapFetchError(err);
    }
  }

  if (WASM_HASH_RE.test(trimmed)) {
    const hash = trimmed.toLowerCase();
    try {
      const bytes = await fetchWasmByHash(hash, fetchOpts);
      if (bytes.byteLength > maxBytes || !hasWasmMagic(bytes)) {
        return {
          ok: false,
          kind: 'invalid_wasm',
          message: `Bytecode for ${hash} is oversized or not a valid WASM module`,
          transient: false,
        };
      }
      return { ok: true, wasmHash: hash, bytes, network: fetchOpts.network };
    } catch (err) {
      return mapFetchError(err);
    }
  }

  return {
    ok: false,
    kind: 'invalid_input',
    message: `Expected a C… contract ID or 64-hex WASM hash, got: ${trimmed}`,
    transient: false,
  };
}

function mapFetchError(err: unknown): WasmResolveOutcome {
  const message = err instanceof Error ? err.message : String(err);

  if (err instanceof ContractNotFound || err instanceof WasmNotFound) {
    return { ok: false, kind: 'not_found', message, transient: false };
  }
  if (err instanceof InvalidWasm) {
    return { ok: false, kind: 'invalid_wasm', message, transient: false };
  }
  if (err instanceof RpcUnavailable) {
    return { ok: false, kind: 'rpc_unavailable', message, transient: true };
  }
  const name = err instanceof Error ? err.name : '';
  if (name === 'ContractNotFound' || name === 'WasmNotFound') {
    return { ok: false, kind: 'not_found', message, transient: false };
  }
  if (name === 'InvalidWasm') {
    return { ok: false, kind: 'invalid_wasm', message, transient: false };
  }
  return { ok: false, kind: 'rpc_unavailable', message, transient: true };
}
