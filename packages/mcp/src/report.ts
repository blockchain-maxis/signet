/** What `check_contract` answers: the structured facts, and the same facts in plain words. */
import { z } from 'zod';
import type { Attestation, Provenance, Verification } from './reads.ts';

const attestationOut = z.object({
  verifier: z.object({
    name: z.string(),
    url: z.string().nullable(),
    handle: z.string().nullable(),
    address: z.string(),
  }),
  status: z.enum(['verified', 'mismatched', 'unverified']),
  method: z.string(),
  result: z.string(),
  reason: z.object({ code: z.number(), slug: z.string(), text: z.string() }).nullable(),
  sourceRepo: z.string().nullable(),
  sourceRev: z.string().nullable(),
  rebuiltHash: z.string().nullable(),
  processedAt: z.string(),
  tx: z.string().nullable(),
  txUrl: z.string().nullable(),
});

export const reportShape = {
  contract: z.string().nullable().describe('The contract ID, or null when a wasm hash was given.'),
  network: z.string().nullable().describe('The network the contract was read on.'),
  deployer: z
    .object({
      address: z.string(),
      deployedAt: z.string().nullable(),
      factoryCreated: z.boolean().nullable(),
      tx: z.string().nullable(),
      txUrl: z.string().nullable(),
    })
    .nullable()
    .describe('Null when Signet does not know, or when a wasm hash was given.'),
  builderHandle: z
    .string()
    .nullable()
    .describe("The Signet handle linked to the deployer's wallet, if any."),
  wasmHash: z.string().nullable().describe('The code checked. Null for a Stellar asset contract.'),
  status: z
    .enum(['verified', 'mismatched', 'unverified'])
    .nullable()
    .describe('Decided by signed attestations only. Null when the contract has no wasm code.'),
  signedAttestations: z.array(attestationOut).describe('Results signed on-chain by a verifier.'),
  reportedAttestations: z
    .array(attestationOut)
    .describe('Unsigned third-party reports. They never decide the status.'),
  unverifiedReasons: z.array(z.string()),
  failedVerifiers: z
    .array(z.object({ id: z.string(), name: z.string(), reason: z.string() }))
    .describe('Verifiers that did not answer, so their results are missing here.'),
};

const report = z.object(reportShape);
export type Report = z.infer<typeof report>;

const EXPLORER_NETWORK: Record<string, string> = { mainnet: 'public', testnet: 'testnet' };

export function txUrl(network: string | null | undefined, tx: string | null): string | null {
  const explorer = network ? EXPLORER_NETWORK[network] : undefined;
  return explorer && tx && /^[0-9a-f]{64}$/i.test(tx)
    ? `https://stellar.expert/explorer/${explorer}/tx/${tx}`
    : null;
}

export function buildReport(
  provenance: Provenance | null,
  verification: Verification | null,
): Report {
  const deployer = provenance?.deployer ?? null;
  const items = (signed: boolean) =>
    (verification?.attestations ?? [])
      .filter((a) => a.signed === signed)
      .map(({ signed: _, ...a }: Attestation) => ({
        ...a,
        // Signed on the attestation registry's network, which may not be the contract's.
        txUrl: signed ? txUrl(verification?.registry?.network, a.tx) : null,
      }));
  return {
    contract: provenance?.address ?? null,
    network: provenance?.network ?? null,
    deployer: deployer && {
      address: deployer.address,
      deployedAt: deployer.deployedAt,
      factoryCreated: deployer.factoryCreated,
      tx: deployer.deployTxHash,
      txUrl: txUrl(provenance?.network, deployer.deployTxHash),
    },
    builderHandle: provenance?.builder?.handle ?? null,
    wasmHash: provenance ? provenance.wasmHash : (verification?.wasmHash ?? null),
    status: verification?.status ?? null,
    signedAttestations: items(true),
    reportedAttestations: items(false),
    unverifiedReasons: verification?.unverifiedReasons ?? [],
    failedVerifiers: verification?.failedVerifiers ?? [],
  };
}

type Item = Report['signedAttestations'][number];

/** Words the text must not use: Signet reports facts and does not vouch for a contract. */
const VOUCHING = /safe|approved|trusted/i;

/**
 * A name chosen by someone else (a handle, a repo, a verifier), only if it is
 * plain enough to quote. The text goes into an agent's context, so a name must
 * not be able to vouch for its contract or carry instructions. The structured
 * output always has the original.
 */
export function quotable(value: string | null, pattern: RegExp): string | null {
  return value && pattern.test(value) && !VOUCHING.test(value) ? value : null;
}

export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const shortAddress = (address: string) => `${address.slice(0, 1)}…${address.slice(-4)}`;

function deployerText(r: Report): string {
  if (!r.contract) return 'This is a wasm hash, so no deployer was looked up.';
  if (!r.deployer) return 'Signet does not know who deployed this contract.';
  const address = shortAddress(r.deployer.address);
  const via = r.deployer.factoryCreated ? ' through a factory contract' : '';
  if (!r.builderHandle) return `Deployed by ${address}${via}, a wallet with no Signet handle.`;
  const handle = quotable(r.builderHandle, /^[a-z0-9_-]{1,32}$/);
  return handle
    ? `Deployed by @${handle} (${address})${via}.`
    : `Deployed by ${address}${via}, a wallet with a Signet handle (see builderHandle).`;
}

function sourceText(a: Item): string {
  const repo = quotable(a.sourceRepo, /^https:\/\/github\.com\/[\w.-]{1,39}\/[\w.-]{1,100}$/);
  if (!repo) return 'the source named in signedAttestations';
  const rev = quotable(a.sourceRev, /^[0-9a-f]{7,64}$/i);
  return repo.replace('https://', '') + (rev ? ` at ${rev.slice(0, 7)}` : '');
}

/** What one signed result says, by how it was reached: only a SEP-58 record is a rebuild. */
function claimText(a: Item): string {
  const source = sourceText(a);
  const matched = a.status === 'verified';
  switch (a.method) {
    case 'Sep58Rebuild':
      return matched
        ? `Its code was rebuilt from ${source} and matched`
        : `Its code was rebuilt from ${source} and did not match`;
    case 'Sep55Attestation':
      return matched
        ? `A SEP-55 build attestation ties its code to ${source}`
        : `A SEP-55 build attestation for ${source} does not match its code`;
    default:
      return matched
        ? `Its code was matched to ${source} by a check other than a SEP-58 rebuild`
        : `Its code did not match ${source} in a check other than a SEP-58 rebuild`;
  }
}

function signedText(items: Item[]): string[] {
  const claims = new Map<string, Item[]>();
  // Mismatches first, so a conflict is never buried.
  for (const status of ['mismatched', 'verified'] as const) {
    for (const item of items.filter((a) => a.status === status)) {
      const claim = claimText(item);
      claims.set(claim, [...(claims.get(claim) ?? []), item]);
    }
  }
  const sentences = [...claims].map(([claim, group]) => {
    const verifiers = new Set(group.map((a) => a.verifier.address)).size;
    const txs = group.flatMap((a) =>
      a.tx && /^[0-9a-f]{64}$/i.test(a.tx) ? a.tx.slice(0, 8) : [],
    );
    const tx = txs.length ? ` (tx ${txs.map((t) => `${t}…`).join(', ')})` : '';
    return `${claim}, signed on-chain by ${count(verifiers, 'verifier')}${tx}.`;
  });

  const undecided = items.filter((a) => a.status === 'unverified');
  if (undecided.length) {
    const slugs = new Set(
      undecided.flatMap((a) => quotable(a.reason?.slug ?? null, /^\w{1,64}$/) ?? []),
    );
    const why = slugs.size ? ` (${[...slugs].join(', ')})` : '';
    sentences.push(`${count(undecided.length, 'signed check')} reached no result${why}.`);
  }
  return sentences;
}

function codeText(r: Report): string[] {
  if (r.status === null)
    return ['It is a Stellar asset contract, so it has no wasm code to check.'];

  const sentences = signedText(r.signedAttestations);
  if (r.status === 'mismatched' && r.signedAttestations.some((a) => a.status === 'verified')) {
    sentences.push('The signed results disagree.');
  }
  if (r.unverifiedReasons.includes('registry_not_configured')) {
    sentences.push(
      'This Signet deployment reads no attestation registry, so whether its code matches any source is unknown.',
    );
  } else if (!r.signedAttestations.length) {
    sentences.push(
      'No verifier has signed a result for its code, so whether it matches any source is unknown.',
    );
  }

  const reports = r.reportedAttestations;
  if (reports.length) {
    const names = new Set(
      reports.map((a) => quotable(a.verifier.name, /^[\w.-]+( [\w.-]+){0,2}$/) ?? 'a third party'),
    );
    const mismatched = reports.filter((a) => a.status === 'mismatched').length;
    sentences.push(
      `${count(reports.length, 'unsigned report')} from ${[...names].join(', ')}` +
        (mismatched ? `, ${mismatched} of which found a mismatch.` : '.'),
    );
  }
  if (r.failedVerifiers.length) {
    sentences.push(
      `${count(r.failedVerifiers.length, 'verifier')} did not answer, so results may be missing.`,
    );
  }
  return sentences;
}

/** The report in one short paragraph. */
export function describeReport(r: Report): string {
  return [deployerText(r), ...codeText(r)].join(' ');
}
