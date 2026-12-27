import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CopyAddress } from '../../p/[handle]/copy-address';
import { SiteFooter } from '../../p/[handle]/_components/site-footer';
import { SiteNav } from '../../p/[handle]/_components/site-nav';
import { truncateMiddle } from '../../../lib/contract-header';
import { buildSelfCheck } from '../../../lib/verify/self-check';
import { loadCardInput } from '../../../lib/verify/card-data';
import { verifyPageMetadata } from '../../../lib/verify/card-text';
import { CONTRACT_ID_RE, loadVerdictData, WASM_HASH_RE } from '../../../lib/verify/load-verdict';
import { ReasonList } from './_components/reason-list';
import { SelfCheck } from './_components/self-check';
import { SignatureList } from './_components/signature-list';
import { VerdictAnnouncer } from './_components/verdict-announcer';

export const dynamic = 'force-dynamic';

/**
 * Its own title, description and card (#1171), so a shared verdict link does
 * not inherit the site-wide defaults. The text comes from the same selection
 * as the card in `opengraph-image.tsx`, and the card image is added by Next
 * from that file, to Open Graph and to the Twitter card.
 */
export async function generateMetadata(props: {
  params: Promise<{ address: string }>;
}): Promise<Metadata> {
  const { address } = await props.params;
  if (!CONTRACT_ID_RE.test(address) && !WASM_HASH_RE.test(address)) return {};
  const { title, description } = verifyPageMetadata(address, await loadCardInput(address));
  const url = `/verify/${address}`;
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, type: 'website' },
    twitter: { card: 'summary_large_image', title, description },
  };
}

/**
 * Verdict page `/verify/[address]` (#1163).
 *
 * Accepts either a Stellar contract ID (`C…`, 56 chars) or a 64-hex WASM hash.
 * Anything else calls `notFound()` before any streaming boundary.
 *
 * Both shapes read in-process through #1162's provenance loader and #1161's
 * verification aggregator (never over HTTP). Where nothing could be checked,
 * the page says so instead of reading as "nobody has checked this".
 */
export default async function VerifyVerdictPage(props: { params: Promise<{ address: string }> }) {
  const { address } = await props.params;
  if (!CONTRACT_ID_RE.test(address) && !WASM_HASH_RE.test(address)) {
    notFound();
  }

  const loaded = await loadVerdictData(address);
  if (loaded.kind === 'invalid') {
    notFound();
  }

  const isContract = loaded.kind === 'contract';
  const { model, verification, wasmHash, network } = loaded;

  const steps = buildSelfCheck({
    address: isContract ? address : null,
    network,
    wasmHash,
    registry: verification?.data.registry ?? null,
    attestations: verification?.data.attestations ?? [],
  });

  return (
    <div className="flex min-h-screen flex-col bg-[#0a0908] text-[#f5f2ed]">
      <SiteNav />
      <main className="flex-1 px-6 py-16">
        <div className="mx-auto max-w-5xl space-y-6">
          <p
            className="text-xs uppercase tracking-widest text-[#a69f95]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            {isContract ? 'Contract verdict' : 'WASM hash verdict'}
            {model.network ? ` · ${model.network}` : ''}
          </p>
          <h1 className="text-3xl font-semibold tracking-tight">{model.headline}</h1>
          <VerdictAnnouncer headline={model.headline} />
          <p className="text-base text-[#c8c2b9]">{model.explanation}</p>
          <p className="text-sm text-[#a69f95]">{model.disclaimer}</p>
          <dl className="text-xs text-[#a69f95]" style={{ fontFamily: 'var(--font-mono)' }}>
            {isContract ? (
              <div>
                <dt className="uppercase tracking-widest">Contract</dt>
                <dd>
                  <CopyAddress
                    address={address}
                    display={address}
                    shortDisplay={truncateMiddle(address, 10, 8)}
                    label="contract address"
                    copiedLabel="Contract address copied"
                  />
                </dd>
              </div>
            ) : null}
            {wasmHash ? (
              <div>
                <dt className="uppercase tracking-widest">WASM hash</dt>
                <dd>
                  <CopyAddress
                    address={wasmHash}
                    display={wasmHash}
                    shortDisplay={truncateMiddle(wasmHash, 10, 8)}
                    label="WASM hash"
                    copiedLabel="WASM hash copied"
                  />
                </dd>
              </div>
            ) : null}
          </dl>
          {isContract ? <section data-slot="deployer-card" /> : null}
          {verification?.ok && verification.data.registry ? (
            <section data-slot="signatures-list" aria-labelledby="signatures-heading">
              <h2
                id="signatures-heading"
                className="mb-4 text-xs uppercase tracking-widest text-[#a69f95]"
                style={{ fontFamily: 'var(--font-mono)' }}
              >
                Who signed this
              </h2>
              <SignatureList payload={verification.data} />
            </section>
          ) : null}
          {verification ? <ReasonList data={verification.data} /> : null}
          <SelfCheck steps={steps} />
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
