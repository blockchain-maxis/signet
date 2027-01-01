/**
 * Verifies one contract or wasm hash and signs what it found (#1147).
 *
 * The SEP-55 tier runs here. SEP-58 rebuilds are not wired in yet, so a wasm
 * that carries SEP-58 metadata only is reported as `not_checked` and nothing is
 * signed for it: "we did not try" is not a verdict.
 */

import { submitAttestation, type AttestOutcome } from './chain/attest.js';
import type { VerifierConfig } from './config.js';
import { logger } from './logger.js';
import { readBuildMeta, type BuildMeta } from './meta.js';
import { toContractAttestation, type TierOutcome } from './outcome.js';
import { verifyJob, type Method } from './pipeline.js';
import { TerminalJobError } from './queue/errors.js';
import { runSep55Tier, type Sep55TierOutcome } from './tiers/sep55-tier.js';
import { resolveWasm, type WasmResolveOutcome } from './wasm.js';

export interface VerifyWasmDeps {
  resolve?: (target: string) => Promise<WasmResolveOutcome>;
  sep55?: (wasmHash: string, sourceRepo: string | undefined) => Promise<Sep55TierOutcome | null>;
  submit?: (wasmHash: string, outcome: TierOutcome) => Promise<AttestOutcome>;
}

export interface MethodReport {
  method: TierOutcome['method'];
  verdict: string;
  slug: string | null;
  sourceUri: string | null;
  commit: string | null;
  attestation: AttestOutcome;
}

export interface VerifyReport {
  target: string;
  wasmHash: string;
  network: string;
  results: MethodReport[];
  /** Methods that could not reach a conclusion this time. Worth a retry. */
  failed: Method[];
  /** What the wasm offers that this verifier did not check. */
  notChecked: string[];
}

const hasSep58 = (meta: BuildMeta) =>
  meta.sep58.bldimg !== undefined || meta.sep58.sourceSha256 !== undefined;

const NO_METADATA: TierOutcome = {
  method: 'Sep58Rebuild',
  verdict: 'Unreproducible',
  slug: 'sep58_metadata_missing',
  evidence: {},
};

export async function verifyTarget(
  target: string,
  config: VerifierConfig,
  deps: VerifyWasmDeps = {},
): Promise<VerifyReport> {
  const resolve = deps.resolve ?? ((t: string) => resolveWasm(t, config));
  const sep55 =
    deps.sep55 ??
    ((hash: string, repo: string | undefined) =>
      runSep55Tier(hash, repo, { token: process.env.VERIFIER_GITHUB_TOKEN }));
  const submit =
    deps.submit ??
    ((hash: string, outcome: TierOutcome) =>
      submitAttestation(toContractAttestation(hash, outcome), config));

  const wasm = await resolve(target);
  if (!wasm.ok) {
    const why = 'message' in wasm ? wasm.message : `${target} is a Stellar asset, it has no wasm`;
    throw wasm.transient ? new Error(why) : new TerminalJobError(why);
  }
  const { wasmHash } = wasm;
  const meta = readBuildMeta(wasm.bytes);
  const sourceRepo = meta.sep55.sourceRepo
    ? `github:${meta.sep55.sourceRepo.owner}/${meta.sep55.sourceRepo.repo}`
    : undefined;

  const results: MethodReport[] = [];
  const sign = async (outcome: TierOutcome) => {
    const attestation = await submit(wasmHash, outcome);
    results.push({
      method: outcome.method,
      verdict: outcome.verdict,
      slug: outcome.slug ?? null,
      sourceUri: outcome.evidence.sourceUri ?? null,
      commit: outcome.evidence.commit ?? null,
      attestation,
    });
  };

  const { failed } = await verifyJob<BuildMeta, Sep55TierOutcome>(
    { wasmHash, kind: 'auto' },
    {
      resolveWasm: async () => meta,
      tiers: {
        sep55: async () => {
          const outcome = await sep55(wasmHash, sourceRepo);
          logger.info({ wasmHash, method: 'sep55', outcome }, 'verify.result');
          return outcome;
        },
      },
      sign: async (_hash, _method, outcome) => {
        // The pipeline never signs an `unknown`; this narrows the type.
        if (outcome.verdict !== 'unknown') await sign(outcome as TierOutcome);
      },
    },
  );

  const notChecked = hasSep58(meta) ? ['sep58'] : [];
  // Nothing to go on at all. That is a finding, and the page can explain it.
  if (!sourceRepo && !hasSep58(meta)) {
    logger.info({ wasmHash, method: 'sep58', outcome: NO_METADATA }, 'verify.result');
    await sign(NO_METADATA);
  }
  return { target, wasmHash, network: wasm.network, results, failed, notChecked };
}
