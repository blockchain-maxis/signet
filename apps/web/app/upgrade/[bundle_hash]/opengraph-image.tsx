import { ImageResponse } from 'next/og';
import { truncateMiddle } from '@/lib/contract-header';
import { loadReportSummary } from '@/lib/upgrade/load-summary';
import { GENERIC_REPORT_HEADLINE } from '@/lib/upgrade/report-model';

export const runtime = 'nodejs';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = 'What a contract upgrade would change, from Signet';

/** The shared-link card (#1200). A missing or edited report draws the generic card. */
export default async function OgImage({ params }: { params: Promise<{ bundle_hash: string }> }) {
  const summary = await loadReportSummary((await params).bundle_hash);
  const where = summary
    ? [
        summary.contract ? truncateMiddle(summary.contract, 8, 6) : null,
        summary.network,
        summary.ledger === null ? null : `ledger ${summary.ledger}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : null;

  return new ImageResponse(
    <div
      style={{
        height: '100%',
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        background: '#0a0908',
        color: '#f5f4ee',
        padding: '72px',
        fontFamily: 'monospace',
      }}
    >
      <div style={{ display: 'flex', fontSize: 28, letterSpacing: 4 }}>SIGNET · UPGRADE CHECK</div>
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ fontSize: 64, fontWeight: 700, lineHeight: 1.1 }}>
          {summary?.headline ?? GENERIC_REPORT_HEADLINE}
        </div>
        {where ? (
          <div style={{ fontSize: 28, color: '#8a8779', marginTop: 24 }}>{where}</div>
        ) : null}
      </div>
      <div style={{ display: 'flex', fontSize: 28, color: '#b8b5a8' }}>
        {summary
          ? `breaking ${summary.counts.breaking} · behavioural ${summary.counts.behavioural} · cost ${summary.counts.cost}`
          : 'signet.dev'}
      </div>
    </div>,
    size,
  );
}
