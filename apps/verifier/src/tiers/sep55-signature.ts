/**
 * @file apps/verifier/src/tiers/sep55-signature.ts
 *
 * Checks the Sigstore signature on a SEP-55 attestation bundle (#1158).
 * SEP-55's own flow reads the attestation from GitHub's API and decodes its
 * payload, but never checks the signature, so on its own the #1145 tier
 * trusts whatever the API returns. A GitHub artifact attestation is a
 * Sigstore bundle, and this checks it offline:
 *
 * - the DSSE signature, the Fulcio certificate chain and the Rekor entry,
 *   against the committed public-good trust root (`sigstore-trusted-root.json`);
 * - the certificate issuer is `https://token.actions.githubusercontent.com`;
 * - the certificate's Source Repository URI (Fulcio OID 1.3.6.1.4.1.57264.1.12)
 *   is `https://github.com/<owner>/<repo>`, the repo from `source_repo`;
 * - the in-toto statement names the wasm hash as a subject. A valid signature
 *   on another artifact's statement is not evidence for this one.
 *
 * Why not the SAN. The SAN is the workflow that signed, and for SEP-55's
 * usual build, a call to the reusable `stellar-expert/soroban-build-workflow`,
 * that is the reusable workflow, not the contract's repo. The recorded Blend
 * bundle is one: its SAN is
 * `https://github.com/stellar-expert/soroban-build-workflow/.github/workflows/release.yml@refs/heads/main`
 * and its Source Repository URI is
 * `https://github.com/blend-capital/blend-contracts-v2`. Matching the SAN
 * against `source_repo` would refuse every such contract. `gh attestation
 * verify --repo` checks the same extension. Both identities go into the
 * evidence: the signer workflow (SAN) and the build config, the contract
 * repo's own workflow and ref (OID .1.18).
 *
 * Outcomes:
 * - `Verified`: `evidence.signature = "verified"`, with the signer workflow
 *   path and ref and the Rekor log index.
 * - `Mismatch`, `attestation_signature_invalid`: the signature, the
 *   certificate, the Rekor entry, the identity or the subject is wrong.
 * - `Error`: the bundle cannot be checked, for example it is malformed, its
 *   transparency log or CA is not in the trust root, or the API gave no
 *   bundle. Never `Verified`.
 * - `NotChecked`: `VERIFIER_SEP55_REQUIRE_SIGNATURE=false`;
 *   `evidence.signature = "not_checked"` and the #1145 behaviour stands.
 *
 * The trust root. `sigstore-trusted-root.json` is the public-good instance's
 * root, the first entry `gh attestation trusted-root` prints (Fulcio, the
 * Rekor logs and the timestamp authority). Sigstore rotates keys, a new
 * Rekor shard for example, so refresh it from the same command when a new
 * log appears; a bundle from a log it lacks is an `Error`, not a `Mismatch`.
 * Bundles from private repos use GitHub's own instance and are out of scope.
 */

import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { bundleFromJSON, type Bundle } from '@sigstore/bundle';
import { TrustedRoot } from '@sigstore/protobuf-specs';
import { toSignedEntity, toTrustMaterial, Verifier, type TrustMaterial } from '@sigstore/verify';

export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';
export const SEP55_SIGNATURE_SLUG = 'attestation_signature_invalid';

export interface Sep55SignatureEvidence {
  signature: 'verified' | 'invalid' | 'not_checked';
  /** The repo of the workflow that signed, which may be a reusable workflow's. */
  signerRepo?: string;
  /** The signer workflow's path, such as `.github/workflows/release.yml`. */
  workflow?: string;
  /** The ref the signer workflow ran at. */
  ref?: string;
  /** The contract repo's own workflow and ref that started the build (OID .1.18). */
  buildConfig?: string;
  /** The contract repo's ref that was built (OID .1.14). */
  sourceRef?: string;
  rekorLogIndex?: string;
  reason?: string;
}

export type Sep55SignatureOutcome =
  | { verdict: 'Verified'; evidence: Sep55SignatureEvidence }
  | { verdict: 'Mismatch'; slug: typeof SEP55_SIGNATURE_SLUG; evidence: Sep55SignatureEvidence }
  | { verdict: 'Error'; message: string; evidence: Sep55SignatureEvidence }
  | { verdict: 'NotChecked'; evidence: Sep55SignatureEvidence };

export interface Sep55SignatureOptions {
  /** `<owner>/<repo>`, from `source_repo`. */
  repo: string;
  /** sha256 of the wasm, lowercase hex. */
  wasmHash: string;
  /** A Sigstore trusted root. Defaults to the committed public-good root. */
  trustedRoot?: unknown;
  /** The OIDC issuer the certificate must name. Defaults to GitHub Actions'. */
  issuer?: string;
  /** Defaults to `VERIFIER_SEP55_REQUIRE_SIGNATURE` (true unless `false`). */
  requireSignature?: boolean;
}

/** `VERIFIER_SEP55_REQUIRE_SIGNATURE`: true unless set to `false` or `0`. */
export function requireSignatureFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.VERIFIER_SEP55_REQUIRE_SIGNATURE?.trim().toLowerCase();
  return !(raw === 'false' || raw === '0');
}

let defaultRoot: unknown;
function publicGoodRoot(): unknown {
  defaultRoot ??= JSON.parse(
    readFileSync(new URL('./sigstore-trusted-root.json', import.meta.url), 'utf8'),
  );
  return defaultRoot;
}

/** Splits a GitHub Actions SAN into the repo, the workflow path and the ref. */
export function parseWorkflowIdentity(
  san: string | undefined,
): { repo: string; workflow: string; ref: string } | undefined {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(\.github\/workflows\/[^@]+)@(.+)$/.exec(
    san ?? '',
  );
  return m ? { repo: m[1] as string, workflow: m[2] as string, ref: m[3] as string } : undefined;
}

const FULCIO = [1, 3, 6, 1, 4, 1, 57264, 1];
const OID_SOURCE_REPOSITORY_URI = [...FULCIO, 12];
const OID_SOURCE_REPOSITORY_REF = [...FULCIO, 14];
const OID_BUILD_CONFIG_URI = [...FULCIO, 18];

type Oid = { oid?: { id: number[] }; value: Buffer };

/** Reads a Fulcio v2 extension, a DER UTF8String, from the signer's OIDs. */
export function fulcioExtension(oids: Oid[] | undefined, id: number[]): string | undefined {
  const ext = oids?.find(
    (o) => o.oid?.id.length === id.length && o.oid.id.every((n, i) => n === id[i]),
  );
  const der = ext?.value;
  if (!der || der[0] !== 0x0c || der.length < 2) return undefined;
  let len = der[1] as number;
  let start = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 2 || der.length < 2 + n) return undefined;
    len = n === 1 ? (der[2] as number) : ((der[2] as number) << 8) | (der[3] as number);
    start = 2 + n;
  }
  if (der.length !== start + len) return undefined;
  return der.subarray(start).toString('utf8');
}

function subjectDigests(bundle: Bundle): string[] {
  if (bundle.content.$case !== 'dsseEnvelope') return [];
  const statement = JSON.parse(bundle.content.dsseEnvelope.payload.toString('utf8')) as {
    subject?: { digest?: { sha256?: string } }[];
  };
  return (statement.subject ?? []).map((s) => s.digest?.sha256 ?? '').filter(Boolean);
}

/** Whether the leaf certificate's issuer is one of the root's CAs, by name. */
function knownIssuer(root: unknown, bundle: Bundle): boolean {
  const material = bundle.verificationMaterial.content;
  const leaf =
    material.$case === 'certificate'
      ? material.certificate.rawBytes
      : material.$case === 'x509CertificateChain'
        ? material.x509CertificateChain.certificates[0]?.rawBytes
        : undefined;
  if (!leaf) return false;
  const issuer = new X509Certificate(leaf).issuer;
  const cas = (
    root as {
      certificateAuthorities?: { certChain?: { certificates?: { rawBytes?: string }[] } }[];
    }
  ).certificateAuthorities;
  return (cas ?? []).some((ca) =>
    (ca.certChain?.certificates ?? []).some(
      (c) =>
        c.rawBytes !== undefined &&
        new X509Certificate(Buffer.from(c.rawBytes, 'base64')).subject === issuer,
    ),
  );
}

function knownLogs(root: unknown, bundle: Bundle): boolean {
  const ids = new Set(
    ((root as { tlogs?: { logId?: { keyId?: string } }[] }).tlogs ?? []).map((t) => t.logId?.keyId),
  );
  return bundle.verificationMaterial.tlogEntries.every((e) =>
    ids.has(e.logId?.keyId.toString('base64')),
  );
}

/**
 * Verifies one attestation bundle (the `bundle` field of an entry in GitHub's
 * `GET /repos/{owner}/{repo}/attestations/sha256:{hash}` answer).
 */
export function verifySep55Signature(
  bundleJson: unknown,
  options: Sep55SignatureOptions,
): Sep55SignatureOutcome {
  if (!(options.requireSignature ?? requireSignatureFromEnv())) {
    return { verdict: 'NotChecked', evidence: { signature: 'not_checked' } };
  }
  if (bundleJson === null || bundleJson === undefined) {
    return {
      verdict: 'Error',
      message: 'the attestation has no inline bundle to check',
      evidence: { signature: 'invalid', reason: 'no bundle' },
    };
  }

  let bundle: Bundle;
  let trust: TrustMaterial;
  const root = options.trustedRoot ?? publicGoodRoot();
  try {
    bundle = bundleFromJSON(bundleJson);
    trust = toTrustMaterial(TrustedRoot.fromJSON(root));
  } catch (err) {
    return {
      verdict: 'Error',
      message: `cannot check the bundle: ${err instanceof Error ? err.message : String(err)}`,
      evidence: { signature: 'invalid', reason: 'malformed' },
    };
  }
  let issuerKnown: boolean;
  try {
    issuerKnown = knownIssuer(root, bundle);
  } catch (err) {
    return {
      verdict: 'Error',
      message: `cannot read the certificates: ${err instanceof Error ? err.message : String(err)}`,
      evidence: { signature: 'invalid', reason: 'malformed' },
    };
  }
  if (!issuerKnown) {
    return {
      verdict: 'Error',
      message: "the bundle's certificate was issued by a CA the trust root does not know",
      evidence: { signature: 'invalid', reason: 'unknown CA' },
    };
  }
  if (!knownLogs(root, bundle)) {
    return {
      verdict: 'Error',
      message: 'the bundle was logged in a transparency log the trust root does not know',
      evidence: { signature: 'invalid', reason: 'unknown log' },
    };
  }

  const rekorLogIndex = bundle.verificationMaterial.tlogEntries[0]?.logIndex;
  const invalid = (reason: string): Sep55SignatureOutcome => ({
    verdict: 'Mismatch',
    slug: SEP55_SIGNATURE_SLUG,
    evidence: { signature: 'invalid', reason, rekorLogIndex },
  });

  let san: string | undefined;
  let oids: Oid[] | undefined;
  try {
    const signer = new Verifier(trust, { tlogThreshold: 1, ctlogThreshold: 1 }).verify(
      toSignedEntity(bundle),
      {
        extensions: { issuer: options.issuer ?? GITHUB_ACTIONS_ISSUER },
      },
    );
    san = signer.identity?.subjectAlternativeName;
    oids = signer.identity?.oids as Oid[] | undefined;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return invalid(`${code ?? 'error'}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const signer = parseWorkflowIdentity(san);
  if (!signer)
    return invalid(`signed by ${san ?? 'an unknown identity'}, not a GitHub Actions workflow`);
  const sourceRepo = fulcioExtension(oids, OID_SOURCE_REPOSITORY_URI);
  // GitHub owner and repo names are case-insensitive.
  if (sourceRepo?.toLowerCase() !== `https://github.com/${options.repo}`.toLowerCase()) {
    return invalid(
      `the certificate's source repository is ${sourceRepo ?? 'missing'}, not ${options.repo}`,
    );
  }
  let digests: string[];
  try {
    digests = subjectDigests(bundle);
  } catch {
    return invalid('the signed statement is not JSON');
  }
  if (!digests.includes(options.wasmHash.toLowerCase())) {
    return invalid(`the signed statement does not name ${options.wasmHash}`);
  }
  return {
    verdict: 'Verified',
    evidence: {
      signature: 'verified',
      signerRepo: signer.repo,
      workflow: signer.workflow,
      ref: signer.ref,
      buildConfig: fulcioExtension(oids, OID_BUILD_CONFIG_URI),
      sourceRef: fulcioExtension(oids, OID_SOURCE_REPOSITORY_REF),
      rekorLogIndex,
    },
  };
}
