/**
 * Pure report model and integrity check for `/upgrade/[bundle_hash]` (#1197).
 *
 * DRAFT NOTE: Depends on #1194 (bundle v2 schema & canonical hash) and #1196
 * (`upgrade-report.json` view schema & committed v2 fixture bundle). Once those
 * merge, align field names directly with `bundle.json` and `upgrade-report.json`
 * and validate against the committed schema in tests.
 */

import { createHash } from 'node:crypto';

export const BUNDLE_HASH_RE = /^[0-9a-f]{64}$/;

export const V1_NO_REPORT_MESSAGE =
  'This bundle has no report; run `signet sandbox report --rerun`';

export const HASH_MISMATCH_MESSAGE = "This report doesn't match its hash";

export function isValidBundleHash(raw: string): boolean {
  return BUNDLE_HASH_RE.test(raw);
}

/**
 * Canonical JSON serialization for bundle hashing:
 * keys sorted by code point, no whitespace, no HTML escaping, excluding `bundleHash`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => k !== 'bundleHash')
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computeBundleHash(bundle: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(bundle), 'utf8').digest('hex');
}

export interface UpgradeReportCheckResult {
  status: 'ok' | 'v1_no_report' | 'hash_mismatch' | 'invalid';
  message?: string;
  computedHash?: string;
  bundle?: Record<string, unknown>;
}

export function verifyBundleForPage(
  urlHash: string,
  rawJson: string,
): UpgradeReportCheckResult {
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

  const computedHash = computeBundleHash(bundle);
  if (computedHash !== urlHash.toLowerCase()) {
    return {
      status: 'hash_mismatch',
      message: HASH_MISMATCH_MESSAGE,
      computedHash,
    };
  }

  return { status: 'ok', computedHash, bundle };
}
