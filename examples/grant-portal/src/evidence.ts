/**
 * Evidence client helpers for `examples/grant-portal` (#1183).
 *
 * DRAFT NOTE: Depends on #1180 (`SDK: getProvenance, getVerification and
 * getEvidence`). Once #1180 merges, replace the local `EvidencePayload` types
 * with `@signet/sdk` exports and wire `src/page.ts` + `README.md`.
 *
 * Shows facts only — never a score, "approved", or "passed" label.
 */

export const MAX_FOOTPRINT_CONTRACTS = 20;

export interface EvidenceAttestationLike {
  signed: boolean;
  method: string;
  result: string;
  handle?: string | null;
  txUrl?: string | null;
}

export interface EvidenceContractLike {
  address: string;
  deployedByApplicant: 'yes' | 'no' | 'unknown';
  verification: {
    attestations: readonly EvidenceAttestationLike[];
  };
  activity: {
    invocations30d: number | null;
    distinctCallers30d: number | null;
    countedSince: string | null;
  };
  flags: readonly string[];
  flagTexts?: Readonly<Record<string, string>>;
}

export interface EvidenceRowView {
  address: string;
  deployedLabel: 'yes' | 'no' | 'could not check';
  codeLabel: string;
  unsignedReportLabel: string | null;
  useLabel: string;
  notes: string[];
  needsLook: boolean;
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function parseFootprintIds(raw: string): { ok: true; ids: string[] } | { ok: false; message: string } {
  const ids = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    return { ok: false, message: 'Enter at least one contract ID.' };
  }
  if (ids.length > MAX_FOOTPRINT_CONTRACTS) {
    return {
      ok: false,
      message: `Enter at most ${MAX_FOOTPRINT_CONTRACTS} contract IDs (received ${ids.length}).`,
    };
  }
  return { ok: true, ids };
}

export function mapEvidenceRow(contract: EvidenceContractLike): EvidenceRowView {
  const deployedLabel =
    contract.deployedByApplicant === 'yes'
      ? 'yes'
      : contract.deployedByApplicant === 'no'
        ? 'no'
        : 'could not check';

  const signed = contract.verification.attestations.filter((a) => a.signed);
  const unsigned = contract.verification.attestations.filter((a) => !a.signed);

  let codeLabel = 'not verified';
  if (signed.some((a) => a.result === 'Mismatch')) {
    codeLabel = 'does not match';
  } else if (signed.some((a) => a.result === 'Verified' && a.method === 'Sep58Rebuild')) {
    codeLabel = 'rebuilt from source and matched';
  } else if (signed.some((a) => a.result === 'Verified' && a.method === 'Sep55Attestation')) {
    codeLabel = 'GitHub build attested';
  } else if (signed.some((a) => a.result === 'Verified' && a.method === 'OutOfBand')) {
    codeLabel = 'source submitted';
  }

  const unsignedReportLabel = unsigned.length > 0 ? 'reported, unsigned' : null;
  const useLabel =
    contract.activity.invocations30d === null
      ? 'not indexed'
      : `${contract.activity.invocations30d} invocations · ${contract.activity.distinctCallers30d ?? 0} callers${
          contract.activity.countedSince ? ` (since ${contract.activity.countedSince})` : ''
        }`;

  const notes = contract.flags.map((f) => contract.flagTexts?.[f] ?? f);
  const needsLook =
    deployedLabel !== 'yes' ||
    codeLabel === 'does not match' ||
    contract.flags.length > 0;

  return {
    address: contract.address,
    deployedLabel,
    codeLabel,
    unsignedReportLabel,
    useLabel,
    notes,
    needsLook,
  };
}

export function renderEvidenceTableHtml(rows: readonly EvidenceRowView[]): string {
  const body = rows
    .map((r) => {
      const tint = r.needsLook ? ' data-needs-look="true"' : '';
      const unsigned = r.unsignedReportLabel
        ? ` <span class="muted">${escapeHtml(r.unsignedReportLabel)}</span>`
        : '';
      const notesHtml = r.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('');
      return `<tr${tint}><td>${escapeHtml(r.address)}</td><td>${escapeHtml(r.deployedLabel)}</td><td>${escapeHtml(r.codeLabel)}${unsigned}</td><td>${escapeHtml(r.useLabel)}</td><td><ul>${notesHtml}</ul></td></tr>`;
    })
    .join('');

  return `<table><thead><tr><th>Contract</th><th>Deployed by applicant</th><th>Code</th><th>Use in the last 30 days</th><th>Notes</th></tr></thead><tbody>${body}</tbody></table>`;
}
