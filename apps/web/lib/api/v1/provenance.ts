// "Who deployed this contract, and what is known about its code?" Joins pieces that already exist;
// the reads are passed in so the join can be tested on its own.

export interface DeploymentRow {
  deployerPubkey: string | null;
  deployTxHash: string | null;
  deployedAt: Date | null;
  wasmHash: string | null;
  network: string;
}

export interface ProvenanceDeps {
  findContract(address: string): Promise<DeploymentRow | null>;
  /** Wallet to Signet handle; null when the wallet has none. */
  lookupHandle(wallet: string): Promise<string | null>;
  /** The hash running now, which an upgrade may have changed since indexing. */
  liveWasmHash(address: string): Promise<string | null>;
}

export async function contractProvenance(address: string, deps: ProvenanceDeps) {
  const [row, liveHash] = await Promise.all([
    deps.findContract(address),
    deps.liveWasmHash(address).catch(() => null),
  ]);
  if (!row && !liveHash) return null;
  const handle = row?.deployerPubkey ? await deps.lookupHandle(row.deployerPubkey) : null;
  return {
    address,
    network: row?.network ?? null,
    deployer: row?.deployerPubkey
      ? {
          wallet: row.deployerPubkey,
          handle,
          txHash: row.deployTxHash,
          deployedAt: row.deployedAt?.toISOString() ?? null,
        }
      : null,
    wasmHash: liveHash ?? row?.wasmHash ?? null,
    /** Null when either side is unknown, which is not the same as "unchanged". */
    upgradedSinceIndexed: liveHash && row?.wasmHash ? liveHash !== row.wasmHash : null,
  };
}
