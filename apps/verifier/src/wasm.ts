/**
 * Resolve deployed contract WASM bytes by contract ID (`C…`) or 64-hex hash (#1140).
 *
 * DRAFT NOTE: Depends on #1139 (`apps/verifier` package scaffold and config).
 * Uses injectable reader callbacks matching `@signet/spec/fetch` so unit tests
 * run standalone until #1139 merges.
 */

export type WasmResolveOutcome =
  | {
      ok: true;
      wasmHash: string;
      bytes: Uint8Array;
      contractId?: string;
      network: string;
    }
  | {
      ok: false;
      kind: 'stellar_asset';
      contractId: string;
      network: string;
      transient: false;
    }
  | {
      ok: false;
      kind: 'not_found' | 'rpc_unavailable' | 'invalid_wasm' | 'invalid_input';
      message: string;
      transient: boolean;
    };

export interface ResolveWasmConfig {
  network: string;
  rpcUrl: string;
}

export interface ResolveWasmDeps {
  fetchWasmHash: (
    contractId: string,
    opts: ResolveWasmConfig,
  ) => Promise<{ executableType: 'wasm'; wasmHash: string } | { executableType: 'stellar_asset' }>;
  fetchWasmByHash: (wasmHash: string, opts: ResolveWasmConfig) => Promise<Uint8Array>;
}

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

export async function resolveWasm(
  input: string,
  config: ResolveWasmConfig,
  deps: ResolveWasmDeps,
): Promise<WasmResolveOutcome> {
  const trimmed = input.trim();

  if (CONTRACT_ID_RE.test(trimmed)) {
    try {
      const instance = await deps.fetchWasmHash(trimmed, config);
      if (instance.executableType === 'stellar_asset') {
        return {
          ok: false,
          kind: 'stellar_asset',
          contractId: trimmed,
          network: config.network,
          transient: false,
        };
      }
      const bytes = await deps.fetchWasmByHash(instance.wasmHash.toLowerCase(), config);
      return {
        ok: true,
        wasmHash: instance.wasmHash.toLowerCase(),
        bytes,
        contractId: trimmed,
        network: config.network,
      };
    } catch (err) {
      return mapFetchError(err);
    }
  }

  if (WASM_HASH_RE.test(trimmed)) {
    const hash = trimmed.toLowerCase();
    try {
      const bytes = await deps.fetchWasmByHash(hash, config);
      return { ok: true, wasmHash: hash, bytes, network: config.network };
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
  const name = err instanceof Error ? err.name : '';
  const message = err instanceof Error ? err.message : String(err);

  if (name === 'ContractNotFound' || name === 'WasmNotFound') {
    return { ok: false, kind: 'not_found', message, transient: false };
  }
  if (name === 'InvalidWasm') {
    return { ok: false, kind: 'invalid_wasm', message, transient: false };
  }
  if (name === 'RpcUnavailable') {
    return { ok: false, kind: 'rpc_unavailable', message, transient: true };
  }
  return { ok: false, kind: 'rpc_unavailable', message, transient: true };
}
