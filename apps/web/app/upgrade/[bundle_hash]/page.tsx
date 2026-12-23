import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { truncateMiddle } from '../../../lib/contract-header';
import { loadReportSummary } from '../../../lib/upgrade/load-summary';
import { createFsReportSource } from '../../../lib/upgrade/report-source';
import {
  isValidBundleHash,
  summariseReport,
  verifyBundleForPage,
} from '../../../lib/upgrade/report-model';

export const dynamic = 'force-dynamic';

export async function generateMetadata(props: {
  params: Promise<{ bundle_hash: string }>;
}): Promise<Metadata> {
  const { bundle_hash } = await props.params;
  const summary = await loadReportSummary(bundle_hash);
  if (!summary) return {};
  const who = summary.contract ? `${truncateMiddle(summary.contract, 8, 6)} · ` : '';
  const title = `Upgrade check · ${who}Signet`;
  const url = `/upgrade/${bundle_hash}`;
  return {
    title,
    description: summary.headline,
    alternates: { canonical: url },
    openGraph: { title, description: summary.headline, url, type: 'website' },
    twitter: { card: 'summary_large_image', title, description: summary.headline },
  };
}

/**
 * Shareable upgrade report page `/upgrade/[bundle_hash]` (#1197).
 *
 * DRAFT NOTE: Validates 64-hex hash, loads `<bundleHash>.json` from
 * `SIGNET_UPGRADE_REPORTS_DIR`, rejects v1 bundles and hash mismatches.
 * Full `upgrade-report.json` rendering will be wired once #1194 and #1196 merge.
 */
export default async function UpgradeReportPage(props: {
  params: Promise<{ bundle_hash: string }>;
}) {
  const { bundle_hash } = await props.params;
  if (!isValidBundleHash(bundle_hash)) {
    notFound();
  }

  const source = createFsReportSource();
  const raw = await source.loadRawBundle(bundle_hash);
  if (raw === null) {
    notFound();
  }

  const check = verifyBundleForPage(bundle_hash, raw);
  if (check.status !== 'ok') {
    return (
      <main className="min-h-screen bg-[#0a0908] text-[#f5f2ed] px-6 py-16">
        <div className="mx-auto max-w-3xl space-y-4">
          <p className="font-mono text-sm text-[#f59e0b]">{check.message}</p>
        </div>
      </main>
    );
  }

  const summary = summariseReport(check.bundle!);

  return (
    <main className="min-h-screen bg-[#0a0908] text-[#f5f2ed] px-6 py-16">
      <div className="mx-auto max-w-3xl space-y-6">
        <p className="font-mono text-xs uppercase tracking-widest text-[#a69f95]">Upgrade report</p>
        {summary ? (
          <h1 className="text-3xl font-semibold tracking-tight">{summary.headline}</h1>
        ) : null}
        <p className="font-mono text-xs text-[#a69f95] break-all">{bundle_hash}</p>
        <p className="text-sm text-[#c8c2b9]">
          Replay it yourself: <code>signet sandbox replay repro.json</code>
        </p>
      </div>
    </main>
  );
}
