/**
 * Pluggable attestation sources for `GET /api/v1/verify/{wasmHash}` (#1161).
 * The on-chain source (#1175) is added when a registry is configured; the DB
 * (#1220) and third-party report (#1177) sources plug in the same way.
 */

export interface SourceVerifier {
  name: string;
  url: string | null;
  handle: string | null;
  address: string;
  /** False when the handle no longer resolves to this address. */
  handleBound?: boolean;
}

export interface SourceRecord {
  verifier: SourceVerifier;
  signed: boolean;
  method: 'Sep58Rebuild' | 'Sep55Attestation' | 'OutOfBand' | 'UpgradeCheck';
  result: 'Verified' | 'Mismatch' | 'Unreproducible' | 'Error' | 'Passed' | 'Failed';
  reasonCode: number;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string | null;
  bundleHash: string | null;
  rebuiltHash: string | null;
  processedAt: string;
  ledger: number | null;
  tx: string | null;
}

export interface AttestationSource {
  id: string;
  kind: 'onchain' | 'reported';
  name: string;
  registry?: { contractId: string; network: string } | null;
  /** The verifiers this source can answer for, when it knows them. */
  verifiers?(): Promise<{ address: string; handle: string }[]>;
  forWasm(wasmHash: string, signal: AbortSignal): Promise<SourceRecord[]>;
}

/** Sources that need no configuration. */
export const DEFAULT_ATTESTATION_SOURCES: readonly AttestationSource[] = [];
