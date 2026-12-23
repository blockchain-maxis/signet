/**
 * Pluggable attestation sources for `GET /api/v1/verify/{wasmHash}` (#1161).
 *
 * DRAFT NOTE: On-chain (#1175), DB (#1220), and unsigned third-party report
 * (#1177) sources plug into `AttestationSource` once those issues merge.
 */

export interface SourceVerifier {
  name: string;
  url: string | null;
  handle: string | null;
  address: string;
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
  forWasm(wasmHash: string, signal: AbortSignal): Promise<SourceRecord[]>;
}

/** Default source list until #1175 lands. */
export const DEFAULT_ATTESTATION_SOURCES: readonly AttestationSource[] = [];
