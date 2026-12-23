import { notFound } from 'next/navigation';
import { buildVerdictModel } from '../../../lib/verify/verdict-model';

export const dynamic = 'force-dynamic';

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;
const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Verdict page `/verify/[address]` (#1163).
 *
 * Accepts either a Stellar contract ID (`C…`, 56 chars) or a 64-hex WASM hash.
 * Anything else returns 404 before any streaming boundary.
 *
 * DRAFT NOTE: Wired to an empty verdict until #1161 (in-process verify loader)
 * and #1162 (in-process provenance loader) merge.
 */
export default async function VerifyVerdictPage(props: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await props.params;
  const isContract = CONTRACT_ID_RE.test(address);
  const isHash = WASM_HASH_RE.test(address);
  if (!isContract && !isHash) {
    notFound();
  }

  const normalizedHash = isHash ? address.toLowerCase() : null;
  const model = buildVerdictModel(
    normalizedHash ? { wasmHash: normalizedHash, attestations: [] } : null,
    null,
  );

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
        <section data-slot="reasons-list" />
      </div>
    </main>
  );
}
