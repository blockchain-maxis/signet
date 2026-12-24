import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getVerification } from '../../../lib/verification/verify';
import { buildUnavailableModel, buildVerdictModel } from '../../../lib/verify/verdict-model';
import { SelfCheck } from './_components/self-check';
import { STELLAR_NETWORK } from '../../../lib/network';
import { buildSelfCheck } from '../../../lib/verify/self-check';
import { ReasonList } from './_components/reason-list';
import { loadCardInput } from '../../../lib/verify/card-data';
import { verifyPageMetadata } from '../../../lib/verify/card-text';

export const dynamic = 'force-dynamic';

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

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
 * Anything else returns 404 before any streaming boundary.
 *
 * A WASM hash is looked up through `getVerification` (#1161). A contract ID
 * needs the provenance loader (#1162) first. Where nothing could be checked,
 * the page says so instead of reading as "nobody has checked this".
 */
export default async function VerifyVerdictPage(props: { params: Promise<{ address: string }> }) {
  const { address } = await props.params;
  const isContract = CONTRACT_ID_RE.test(address);
  const isHash = WASM_HASH_RE.test(address);
  if (!isContract && !isHash) {
    notFound();
  }

  const normalizedHash = isHash ? address.toLowerCase() : null;
  const result = normalizedHash ? await getVerification(normalizedHash) : null;
  const model =
    result?.ok && result.data.registry
      ? buildVerdictModel(result.data, {
          network: result.data.registry.network,
          currentWasmHash: null,
        })
      : buildUnavailableModel(normalizedHash);

  const steps = buildSelfCheck({
    address: isContract ? address : null,
    network: STELLAR_NETWORK,
    wasmHash: normalizedHash,
    registry: result?.data.registry ?? null,
    attestations: result?.data.attestations ?? [],
  });

  return (
    <main className="min-h-screen bg-[#0a0908] text-[#f5f2ed] px-6 py-16">
      <div className="mx-auto max-w-3xl space-y-6">
        <p className="font-mono text-xs uppercase tracking-widest text-[#a69f95]">
          {isContract ? 'Contract verdict' : 'WASM hash verdict'}
          {model.network ? ` · ${model.network}` : ''}
        </p>
        <h1 className="text-3xl font-semibold tracking-tight">{model.headline}</h1>
        <p className="text-base text-[#c8c2b9]">{model.explanation}</p>
        <p className="text-sm text-[#a69f95]">{model.disclaimer}</p>
        <div className="font-mono text-xs text-[#a69f95] break-all">
          {isContract ? address : normalizedHash}
        </div>
        {isContract ? <section data-slot="deployer-card" /> : null}
        <section data-slot="signatures-list" />
        {result ? <ReasonList data={result.data} /> : null}
        <SelfCheck steps={steps} />
      </div>
    </main>
  );
}
