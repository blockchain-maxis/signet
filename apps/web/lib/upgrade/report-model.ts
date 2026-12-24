/**
 * Pure report model and integrity check for `/upgrade/[bundle_hash]` (#1197).
 *
 * Reads the full v2 repro bundle (`sandbox/protocol/schema/v1/bundle.json`),
 * recomputes its canonical SHA-256 hash (#1194), and maps `bundle.report`
 * into the view rendered on `/upgrade/[bundle_hash]`.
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

export type DiffClass = 'breaking' | 'behavioural' | 'cost';

export interface FunctionChangeGroup {
  functionName: string;
  classes: DiffClass[];
  differences: Array<{ class: string; text: string }>;
}

export interface ReportFinding {
  name: string;
  class?: string;
  reason: string;
  failed: boolean;
}

export interface ReportReplayRow {
  name: string;
  functionName: string;
  source: 'saved' | 'real';
  status: 'pass' | 'fail';
  group: string;
  fidelityLabel: string;
  fidelityReason: string | null;
  txHash: string | null;
  txUrl: string | null;
  ledger: number | null;
  differences: Array<{ class: string; text: string }>;
}

export interface UpgradeReportView {
  headline: string;
  result: 'passed' | 'failed';
  contract: string | null;
  network: string | null;
  ledger: number | null;
  deployedWasmHash: string | null;
  localWasmHash: string | null;
  source: { repo: string; commit: string; path?: string } | null;
  counts: { breaking: number; behavioural: number; cost: number };
  changesByFunction: FunctionChangeGroup[];
  specFindings: ReportFinding[];
  layoutFindings: ReportFinding[];
  replays: ReportReplayRow[];
}

interface RawReplay {
  name?: string;
  source?: 'saved' | 'real';
  tx?: string;
  ledger?: number;
  function?: string;
  group?: string;
  failed?: boolean;
  differences?: Array<{ class: string; text: string }>;
  fidelity?: { high: boolean; reason?: string };
}

interface RawReport {
  replays?: RawReplay[];
  spec?: ReportFinding[];
  layout?: ReportFinding[];
  result?: 'passed' | 'failed';
}

const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;
const CHANGE_CLASSES: readonly DiffClass[] = ['breaking', 'behavioural', 'cost'];

function explorerTxUrl(network: string | null, txHash: string | null): string | null {
  if (!txHash || !TX_HASH_RE.test(txHash)) return null;
  const seg = network === 'mainnet' || network === 'public' ? 'public' : 'testnet';
  return `https://stellar.expert/explorer/${seg}/tx/${txHash.toLowerCase()}`;
}

/**
 * The words the page and its social card both use (#1200), taken from a
 * verified bundle's `report`. Null when the bundle carries none.
 */
export function summariseReport(bundle: Record<string, unknown>): ReportSummary | null {
  const report = bundle.report as RawReport | undefined;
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

/**
 * Maps a verified v2 repro bundle into the structured page view rendered at
 * `/upgrade/[bundle_hash]` (#1197).
 */
export function buildUpgradeReportView(
  bundle: Record<string, unknown>,
): UpgradeReportView | null {
  const summary = summariseReport(bundle);
  if (!summary) return null;

  const report = bundle.report as RawReport;
  const rawReplays = report.replays ?? [];

  const byFn = new Map<
    string,
    { classes: Set<DiffClass>; differences: Array<{ class: string; text: string }> }
  >();

  const replays: ReportReplayRow[] = rawReplays.map((r) => {
    const fn = r.function ?? '(unknown)';
    const diffs = Array.isArray(r.differences) ? r.differences : [];
    for (const d of diffs) {
      if (CHANGE_CLASSES.includes(d.class as DiffClass)) {
        let bucket = byFn.get(fn);
        if (!bucket) {
          bucket = { classes: new Set(), differences: [] };
          byFn.set(fn, bucket);
        }
        bucket.classes.add(d.class as DiffClass);
        bucket.differences.push({ class: d.class, text: d.text });
      }
    }

    const source = r.source === 'real' ? 'real' : 'saved';
    const fidelityLabel =
      source === 'saved'
        ? 'saved call'
        : r.fidelity?.high === false
          ? 'low fidelity'
          : 'high fidelity';
    const txHash = typeof r.tx === 'string' && r.tx ? r.tx : null;

    return {
      name: r.name ?? fn,
      functionName: fn,
      source,
      status: r.failed ? 'fail' : 'pass',
      group: r.group ?? '',
      fidelityLabel,
      fidelityReason: r.fidelity?.reason ?? null,
      txHash,
      txUrl: explorerTxUrl(summary.network, txHash),
      ledger: typeof r.ledger === 'number' ? r.ledger : null,
      differences: diffs,
    };
  });

  const changesByFunction: FunctionChangeGroup[] = [...byFn.entries()].map(
    ([functionName, entry]) => ({
      functionName,
      classes: CHANGE_CLASSES.filter((c) => entry.classes.has(c)),
      differences: entry.differences,
    }),
  );

  const wasm = bundle.wasm as
    | { deployed?: { sha256?: string }; local?: { sha256?: string } }
    | undefined;
  const source = bundle.source as { repo?: string; commit?: string; path?: string } | undefined;

  return {
    headline: summary.headline,
    result: report.result === 'failed' ? 'failed' : 'passed',
    contract: summary.contract,
    network: summary.network,
    ledger: summary.ledger,
    deployedWasmHash: wasm?.deployed?.sha256 ?? null,
    localWasmHash: wasm?.local?.sha256 ?? null,
    source:
      source?.repo && source?.commit
        ? {
            repo: source.repo,
            commit: source.commit,
            ...(source.path ? { path: source.path } : {}),
          }
        : null,
    counts: summary.counts,
    changesByFunction,
    specFindings: Array.isArray(report.spec) ? report.spec : [],
    layoutFindings: Array.isArray(report.layout) ? report.layout : [],
    replays,
  };
}
