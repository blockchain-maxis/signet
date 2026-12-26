import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CopyAddress } from '../../p/[handle]/copy-address';
import { SiteFooter } from '../../p/[handle]/_components/site-footer';
import { SiteNav } from '../../p/[handle]/_components/site-nav';
import { truncateMiddle } from '../../../lib/contract-header';
import { loadReportSummary } from '../../../lib/upgrade/load-summary';
import { createFsReportSource } from '../../../lib/upgrade/report-source';
import {
  buildUpgradeReportView,
  isValidBundleHash,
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
 * Loads the full v2 repro bundle named `<bundleHash>.json` from
 * `SIGNET_UPGRADE_REPORTS_DIR`, recomputes its canonical SHA-256 hash (#1194),
 * rejects v1 bundles and hash mismatches, and renders the structured upgrade
 * report in plain words.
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
      <div className="flex min-h-screen flex-col bg-[#0a0908] text-[#f5f2ed]">
        <SiteNav />
        <main className="flex-1 px-6 py-16">
          <div className="mx-auto max-w-3xl space-y-4">
            <h1 className="text-3xl font-semibold tracking-tight">This report cannot be shown</h1>
            <p className="font-mono text-sm text-[#f59e0b]">{check.message}</p>
          </div>
        </main>
        <SiteFooter />
      </div>
    );
  }

  const view = buildUpgradeReportView(check.bundle!);
  if (!view) {
    notFound();
  }

  return (
    <div className="flex min-h-screen flex-col bg-[#0a0908] text-[#f5f2ed]">
      <SiteNav />
      <main className="flex-1 px-6 py-16">
        <div className="mx-auto max-w-4xl space-y-10">
          <header className="space-y-4 border-b border-[#1f1d19] pb-8">
            <p className="font-mono text-xs uppercase tracking-widest text-[#a69f95]">
              Upgrade report
              {view.network ? ` · ${view.network}` : ''}
              {view.ledger !== null ? ` · ledger ${view.ledger}` : ''}
            </p>
            <h1 className="text-3xl font-semibold tracking-tight">{view.headline}</h1>
            <dl className="grid gap-2 font-mono text-xs text-[#a69f95] sm:grid-cols-2">
              {view.contract ? (
                <div>
                  <dt className="uppercase tracking-wider text-[#8a8779]">Contract</dt>
                  <dd>
                    <CopyAddress
                      address={view.contract}
                      display={truncateMiddle(view.contract, 10, 8)}
                      label="contract address"
                      copiedLabel="Contract address copied"
                    />
                  </dd>
                </div>
              ) : null}
              <div>
                <dt className="uppercase tracking-wider text-[#8a8779]">Bundle hash</dt>
                <dd>
                  <CopyAddress
                    address={bundle_hash}
                    display={truncateMiddle(bundle_hash, 10, 8)}
                    label="bundle hash"
                    copiedLabel="Bundle hash copied"
                  />
                </dd>
              </div>
              {view.deployedWasmHash ? (
                <div>
                  <dt className="uppercase tracking-wider text-[#8a8779]">Deployed WASM</dt>
                  <dd>
                    <CopyAddress
                      address={view.deployedWasmHash}
                      display={truncateMiddle(view.deployedWasmHash, 10, 8)}
                      label="deployed WASM hash"
                      copiedLabel="Deployed WASM hash copied"
                    />
                  </dd>
                </div>
              ) : null}
              {view.localWasmHash ? (
                <div>
                  <dt className="uppercase tracking-wider text-[#8a8779]">Candidate WASM</dt>
                  <dd>
                    <CopyAddress
                      address={view.localWasmHash}
                      display={truncateMiddle(view.localWasmHash, 10, 8)}
                      label="candidate WASM hash"
                      copiedLabel="Candidate WASM hash copied"
                    />
                  </dd>
                </div>
              ) : null}
            </dl>
          </header>

          {view.changesByFunction.length > 0 ? (
            <section className="space-y-4">
              <h2 className="font-mono text-xs uppercase tracking-widest text-[#a69f95]">
                Changes by function
              </h2>
              <ul className="space-y-3">
                {view.changesByFunction.map((group) => (
                  <li
                    key={group.functionName}
                    className="border border-[#1f1d19] bg-[#0e0d0b] p-4 space-y-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="text-sm font-medium text-[#f5f2ed]">
                        {group.functionName}
                      </code>
                      {group.classes.map((cls) => (
                        <span
                          key={cls}
                          className="border border-[#3a362e] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-[#c8c2b9]"
                        >
                          {cls}
                        </span>
                      ))}
                    </div>
                    <ul className="list-disc pl-5 text-sm text-[#c8c2b9] space-y-1">
                      {group.differences.map((d, i) => (
                        <li key={i}>
                          <span className="font-mono text-xs text-[#a69f95]">[{d.class}]</span>{' '}
                          {d.text}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {view.specFindings.length > 0 || view.layoutFindings.length > 0 ? (
            <section className="space-y-4">
              <h2 className="font-mono text-xs uppercase tracking-widest text-[#a69f95]">
                Interface and storage layout findings
              </h2>
              <ul className="space-y-2 text-sm text-[#c8c2b9]">
                {[...view.specFindings, ...view.layoutFindings].map((f, idx) => (
                  <li key={`${f.name}-${idx}`} className="border border-[#1f1d19] p-3">
                    <span className="font-mono text-xs text-[#f5f2ed]">{f.name}</span>
                    {f.class ? (
                      <span className="ml-2 font-mono text-xs text-[#a69f95]">({f.class})</span>
                    ) : null}
                    <p className="mt-1 text-xs text-[#c8c2b9]">{f.reason}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="space-y-4">
            <h2
              id="replays-heading"
              className="font-mono text-xs uppercase tracking-widest text-[#a69f95]"
            >
              Replayed calls ({view.replays.length})
            </h2>
            {/* Focusable, so the table can be scrolled with the keyboard. */}
            <div
              role="region"
              aria-labelledby="replays-heading"
              tabIndex={0}
              className="overflow-x-auto border border-[#1f1d19] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b]"
            >
              <table className="w-full min-w-[40rem] text-left text-sm">
                <thead className="border-b border-[#1f1d19] bg-[#0e0d0b] font-mono text-xs uppercase tracking-wider text-[#8a8779]">
                  <tr>
                    <th scope="col" className="sticky left-0 bg-[#0e0d0b] px-4 py-3">
                      Call
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Function
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Result
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Fidelity
                    </th>
                    <th scope="col" className="px-4 py-3">
                      Transaction
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1f1d19]">
                  {view.replays.map((row, idx) => (
                    <tr key={`${row.name}-${idx}`}>
                      <td className="sticky left-0 bg-[#0a0908] px-4 py-3 font-mono text-xs text-[#f5f2ed]">
                        {row.name}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-[#c8c2b9]">
                        {row.functionName}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs uppercase">
                        {row.status === 'fail' ? (
                          <span className="text-[#e05a4b]">fail</span>
                        ) : (
                          <span className="text-[#a3be8c]">pass</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#c8c2b9]">
                        <span className="font-mono">{row.fidelityLabel}</span>
                        {row.fidelityReason ? (
                          <span className="block text-[#8a8779]">{row.fidelityReason}</span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs">
                        {row.txHash && row.txUrl ? (
                          <a
                            href={row.txUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex min-h-11 min-w-11 items-center text-[#e05a4b] underline-offset-2 hover:underline"
                          >
                            {truncateMiddle(row.txHash, 8, 6)}
                          </a>
                        ) : (
                          <span className="text-[#8a8779]">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <footer className="border-t border-[#1f1d19] pt-6 text-sm text-[#c8c2b9]">
            Replay it yourself:{' '}
            <code className="font-mono text-[#f5f2ed]">signet sandbox replay repro.json</code>
          </footer>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
