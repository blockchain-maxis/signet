// Deliberate public type surface for @signet/sdk.
//
// The handful of domain types the client's signatures use are declared here,
// not re-exported from the internal `@signet/types` package: that package is
// private to the monorepo, so a published `.d.ts` that imported it would not
// resolve for anyone outside it, and re-exporting it would make its internal
// shapes part of this package's public contract. `index.test.ts` fails if an
// internal export leaks in.

/** A Signet handle: lowercase, `/^[a-z0-9_-]{1,32}$/`. */
export type Handle = string;

/** A Stellar account or contract address (G… / C…). */
export type StellarAddress = string;

/** A single handle ↔ wallet binding from the on-chain registry. */
export interface RegistryEntry {
  handle: Handle;
  wallet: StellarAddress;
}

/** The registry's binding counter. */
export interface RegistryCount {
  count: number;
}

import type { components, operations } from './generated/v1.ts';

/**
 * The v1 API's types, generated from `docs/api/openapi-v1.json` by
 * openapi-typescript (`pnpm --filter @signet/sdk generate`), so the SDK and the
 * API cannot drift.
 */
export type V1Schemas = components['schemas'];
export type V1Operations = operations;

/** The `data` of an operation's 200 response, by its OpenAPI `operationId`. */
export type V1Data<Op extends keyof operations> = operations[Op]['responses'] extends {
  200: { content: { 'application/json': { data: infer D } } };
}
  ? D
  : never;

/** The `meta` of an operation's 200 response, when it has one. */
export type V1Meta<Op extends keyof operations> = operations[Op]['responses'] extends {
  200: { content: { 'application/json': { meta: infer M } } };
}
  ? M
  : never;

/**
 * A profile as `GET /api/v1/profiles/{handle}` returns it. Since 0.1.0 this is
 * the v1 shape (`displayName`, `primaryWallet`, `wallets`, `counts`, …), not the
 * old tRPC `{ handle, profile, stats }`; see the README's migration note.
 */
export type ProfileResponse = V1Schemas['Profile'];

// ─── Verification (#1180) ────────────────────────────────────────────────────
//
// The OpenAPI document does not describe these in full yet: it has no
// provenance operation and types the items below as bare objects. What it does
// describe comes from the generated types; the rest is declared here from the
// server's own shapes, until #1179 adds the schemas.

/** Why a hash is not verified. Open: the API may add reasons, so handle an unknown one. */
export type UnverifiedReason =
  | 'no_attestations'
  | 'only_unsigned_reports'
  | 'registry_not_configured'
  | (string & {});

/**
 * One verifier's result for a WASM hash. Only a `signed: true` item is an
 * attestation, signed on-chain by its verifier. A `signed: false` item is a
 * third party's report: it never counts toward `Verification.status`.
 */
export interface VerificationAttestation {
  verifier: {
    name: string;
    url: string | null;
    handle: Handle | null;
    address: string;
    /** False when the handle no longer resolves to this address. */
    handleBound?: boolean;
  };
  status: 'verified' | 'mismatched' | 'unverified';
  signed: boolean;
  method: 'Sep58Rebuild' | 'Sep55Attestation' | 'OutOfBand' | 'UpgradeCheck';
  result: 'Verified' | 'Mismatch' | 'Unreproducible' | 'Error' | 'Passed' | 'Failed';
  reason: { code: number; slug: string; text: string } | null;
  sourceRepo: string | null;
  sourceRev: string | null;
  sourceUri: string;
  sourceSha256: string | null;
  buildImage: string | null;
  bundleHash: string | null;
  /** The hash the verifier's build gave, when it did not match. */
  rebuiltHash: string | null;
  processedAt: string;
  ledger: number | null;
  /** The signing transaction, on `Verification.registry.network`. */
  tx: string | null;
}

/** Who verified the code behind a WASM hash (`GET /api/v1/verify/{wasmHash}`). */
export type Verification = Omit<
  V1Data<'getVerification'>,
  'attestations' | 'upgradeChecks' | 'queriedVerifiers' | 'failedVerifiers' | 'unverifiedReasons'
> & {
  attestations: VerificationAttestation[];
  /** `UpgradeCheck` records, which say nothing about the source. */
  upgradeChecks: VerificationAttestation[];
  queriedVerifiers: {
    id: string;
    name: string;
    kind: 'onchain' | 'reported';
    handle: Handle | null;
  }[];
  /** Verifiers that did not answer, so their results are missing. */
  failedVerifiers: {
    id: string;
    name: string;
    reason: 'timeout' | 'unavailable' | 'invalid_response';
  }[];
  unverifiedReasons: UnverifiedReason[];
};

/**
 * Who deployed a contract, and what is known about its code
 * (`GET /api/v1/contracts/{address}/provenance`, as #1162 specifies it).
 */
export interface Provenance {
  address: StellarAddress;
  network: string;
  contractType: 'wasm' | 'stellar_asset';
  /** The code running now. Null for a Stellar asset contract. */
  wasmHash: string | null;
  /** Null when the deployer is not known. */
  deployer: {
    address: StellarAddress;
    deployTxHash: string | null;
    deployedAt: string | null;
    source: string;
    /** Null when unknown. */
    factoryCreated: boolean | null;
  } | null;
  /** The handle the deployer's wallet is linked to, or null. */
  builder: {
    handle: Handle;
    wallet: StellarAddress;
    walletSource: string;
    bindingNetwork: string;
  } | null;
  /** Null when `wasmHash` is. */
  verification: {
    status: Verification['status'];
    signedCount: number;
    reportedCount: number;
    verifiers: Handle[];
    unverifiedReasons: UnverifiedReason[];
  } | null;
  otherContracts: {
    items: { address: StellarAddress; wasmHash: string | null; deployedAt: string | null }[];
    truncated: boolean;
  };
  /** Null when the contract is not indexed. */
  activity: {
    txCount24h: number;
    txCountTotal: number;
    lastActivity: string | null;
    countedSince: string | null;
    totalIsFloor: boolean;
  } | null;
}

/** The facts about one claimed contract. No score and no verdict on the applicant. */
export interface EvidenceContract {
  address: StellarAddress;
  /** `unknown` means it could not be checked, which is not a `no`. */
  deployedByApplicant: 'yes' | 'no' | 'unknown';
  attribution: { wallet: StellarAddress; method: string } | null;
  deployer: { address: StellarAddress | null; factoryCreated: boolean } | null;
  /** Null when it could not be checked. */
  verification: { status: Verification['status']; signedCount?: number } | null;
  activity: {
    invocations30d: number | null;
    distinctCallers30d: number | null;
    lastActivity: string | null;
    countedSince: string | null;
    totalIsFloor: boolean;
    source: 'db' | 'none';
    /** The 30-day calls split by caller, when the invocations were read. */
    callers?: {
      applicantWallets: { invocations: number; accounts: number };
      others: { invocations: number; accounts: number };
      /** Null when it could not be checked. */
      othersFundedByApplicant: number | null;
    };
  };
  /** Open: the API may add flags. */
  flags: (
    | 'factory_created'
    | 'creator_unknown'
    | 'not_indexed'
    | 'activity_window_partial'
    | 'testnet_only'
    | 'not_deployed_by_applicant'
    | (string & {})
  )[];
}

/** Evidence for a handle's claimed contracts (`GET /api/v1/evidence`). */
export type Evidence = Omit<V1Data<'getEvidence'>, 'contracts'> & {
  contracts: EvidenceContract[];
};
