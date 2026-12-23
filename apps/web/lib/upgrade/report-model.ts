/**
 * Pure report model and integrity check for `/upgrade/[bundle_hash]` (#1197).
 *
 * DRAFT NOTE: Depends on #1194 (bundle v2 schema & canonical hash) and #1196
 * (`upgrade-report.json` view schema & committed v2 fixture bundle). Once those
 * merge, align field names directly with `bundle.json` and `upgrade-report.json`
 * and validate against the committed schema in tests.
 */

import { bundleHash } from './canonical-bundle.mjs';

export const BUNDLE_HASH_RE = /^[0-9a-f]{64}$/;

export const V1_NO_REPORT_MESSAGE =
  'This bundle has no report; run `signet sandbox report --rerun`';

export const HASH_MISMATCH_MESSAGE = "This report doesn't match its hash";

export function isValidBundleHash(raw: string): boolean {
  return BUNDLE_HASH_RE.test(raw);
}

export interface UpgradeReportCheckResult {
  status: 'ok' | 'v1_no_report' | 'hash_mismatch' | 'invalid';
  message?: string;
  computedHash?: string;
  bundle?: Record<string, unknown>;
}

export function verifyBundleForPage(urlHash: string, rawJson: string): UpgradeReportCheckResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { status: 'invalid', message: HASH_MISMATCH_MESSAGE };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', message: HASH_MISMATCH_MESSAGE };
  }

  const bundle = parsed as Record<string, unknown>;
  const version = bundle.version;
  if (version === 1) {
    return { status: 'v1_no_report', message: V1_NO_REPORT_MESSAGE };
  }
  if (version !== 2) {
    return { status: 'invalid', message: V1_NO_REPORT_MESSAGE };
  }

  let computedHash: string;
  try {
    // From the text, not the parsed object: numbers are hashed as written.
    computedHash = bundleHash(rawJson);
  } catch {
    return { status: 'invalid', message: HASH_MISMATCH_MESSAGE };
  }
  if (computedHash !== urlHash.toLowerCase()) {
    return {
      status: 'hash_mismatch',
      message: HASH_MISMATCH_MESSAGE,
      computedHash,
    };
  }

  return { status: 'ok', computedHash, bundle };
}

export const GENERIC_REPORT_HEADLINE = 'Check what an upgrade would change';

export interface ReportSummary {
  headline: string;
  contract: string | null;
  network: string | null;
  ledger: number | null;
  counts: { breaking: number; behavioural: number; cost: number };
}

/**
 * The words the page and its social card both use (#1200), taken from a
 * verified bundle's `report`. Null when the bundle carries none.
 */
export function summariseReport(bundle: Record<string, unknown>): ReportSummary | null {
  const report = bundle.report as
    { replays?: { group?: string; source?: string }[]; result?: string } | undefined;
  if (!report || !Array.isArray(report.replays)) return null;

  const replays = report.replays.filter((r) => r.group !== 'ignored' && r.group !== 'expected');
  const count = (group: string) => replays.filter((r) => r.group === group).length;
  const counts = {
    breaking: count('breaking'),
    behavioural: count('behavioural'),
    cost: count('cost'),
  };
  const total = replays.length;
  const calls = total > 0 && replays.every((r) => r.source === 'real') ? 'real calls' : 'calls';

  let headline: string;
  if (counts.breaking) headline = `${counts.breaking} of ${total} ${calls} would now break`;
  else if (report.result === 'failed') headline = 'This upgrade failed its check';
  else if (counts.behavioural)
    headline = `${counts.behavioural} of ${total} ${calls} would behave differently`;
  else if (counts.cost) headline = `${counts.cost} of ${total} ${calls} would cost differently`;
  else if (total === 0) headline = 'No calls were replayed';
  else headline = `No difference found in ${total} replayed ${calls}`;

  const fork = bundle.fork as { contract?: string; ledger?: number } | undefined;
  const network = bundle.network as { name?: string; passphrase?: string } | undefined;
  return {
    headline,
    contract: fork?.contract ?? null,
    network: network?.name ?? network?.passphrase ?? null,
    ledger: fork?.ledger ?? null,
    counts,
  };
}
