import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { SignetMonogram } from '../(marketing)/components/signet-monogram';
import { CopyAddress } from '../p/[handle]/copy-address';
import { truncateMiddle } from '@/lib/contract-header';
import { loadEvidence } from '@/lib/evidence/loader';
import {
  buildEvidenceView,
  contractListMessage,
  EVIDENCE_DISCLAIMER,
  MAX_EVIDENCE_CONTRACTS,
  parseContractList,
  parseHandleInput,
  type EvidenceView,
} from '@/lib/evidence/rows';

type Search = Promise<{ handle?: string | string[]; contracts?: string | string[] }>;

const MONO = { fontFamily: 'var(--font-mono)' } as const;

const LINK =
  'text-[#e05a4b] transition-colors hover:text-[#f0806f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]';

function first(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Search;
}): Promise<Metadata> {
  const params = await searchParams;
  const hasQuery = first(params.handle) !== '' || first(params.contracts) !== '';
  const description = "Check a grant applicant's claimed contracts against what is on chain.";
  return {
    title: 'Evidence · Signet',
    description,
    openGraph: { title: 'Evidence · Signet', description },
    ...(hasQuery ? { robots: { index: false } } : {}),
  };
}

async function resolveView(handleRaw: string, contractsRaw: string): Promise<EvidenceView | null> {
  if (handleRaw === '' && contractsRaw === '') return null;
  const handle = parseHandleInput(handleRaw);
  if (!handle) {
    return {
      kind: 'message',
      title: 'Check the handle',
      text:
        handleRaw.trim() === ''
          ? 'Enter the applicant\u2019s handle.'
          : `"${handleRaw.trim()}" is not a Signet handle.`,
    };
  }
  const parsed = parseContractList(contractsRaw);
  if (parsed.kind !== 'ok') {
    return { kind: 'message', title: 'Check the contract IDs', text: contractListMessage(parsed) };
  }
  return buildEvidenceView(await loadEvidence(handle, parsed.contracts, await headers()));
}

/**
 * `/evidence` (#1173): a reviewer pastes a handle and the contracts an applicant
 * claims, and gets one row of facts per contract. A plain GET form, so it works
 * without JavaScript. The wording rules live in `lib/evidence/rows.ts`.
 */
export default async function EvidencePage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  const handleRaw = first(params.handle);
  const contractsRaw = first(params.contracts);
  const view = await resolveView(handleRaw, contractsRaw);

  return (
    <div className="relative min-h-screen bg-[#0a0908] text-[#f5f4ee]">
      <nav className="flex items-center justify-between border-b border-[#1f1d19] px-8 py-3 md:px-14">
        <a href="/" className="flex min-h-11 min-w-11 items-center gap-3">
          <SignetMonogram className="h-5 w-5 text-[#f5f4ee]" />
          <span className="text-[14px] font-medium tracking-tight">Signet</span>
        </a>
      </nav>

      <header className="border-b border-[#1f1d19] px-8 py-16 md:px-14 md:py-20">
        <div className="max-w-5xl">
          <div
            className="text-[11px] uppercase tracking-[0.26em] text-[var(--text-muted)]"
            style={MONO}
          >
            For grant reviewers
          </div>
          <h1
            className="mt-5 text-[48px] font-bold leading-[0.96] tracking-[-0.025em] text-[#f5f4ee] md:text-[72px]"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            Evidence
          </h1>
          <p className="mt-5 max-w-[560px] text-[16px] leading-[1.6] text-[#8a8779]">
            Paste an applicant&apos;s handle and the contracts they claim. Each contract gets a row:
            who deployed it, whether its source was checked, and how it is used.
          </p>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-8 py-16 md:px-14">
        <form
          method="GET"
          action="/evidence"
          className="mb-10 grid gap-4"
          data-testid="evidence-form"
        >
          <label
            htmlFor="handle"
            className="text-[11px] uppercase tracking-[0.22em] text-[#8a8779]"
            style={MONO}
          >
            Applicant handle
          </label>
          <input
            id="handle"
            name="handle"
            type="text"
            defaultValue={handleRaw}
            autoComplete="off"
            spellCheck={false}
            className="min-h-11 border border-[#1f1d19] bg-[#0e0d0b] px-4 py-2 text-[14px] text-[#f5f4ee] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b]"
            style={MONO}
          />
          <label
            htmlFor="contracts"
            className="text-[11px] uppercase tracking-[0.22em] text-[#8a8779]"
            style={MONO}
          >
            Claimed contract IDs
          </label>
          <textarea
            id="contracts"
            name="contracts"
            rows={5}
            defaultValue={contractsRaw}
            aria-describedby="contracts-hint"
            spellCheck={false}
            className="border border-[#1f1d19] bg-[#0e0d0b] px-4 py-2 text-[14px] text-[#f5f4ee] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b]"
            style={MONO}
          />
          <p id="contracts-hint" className="text-[12px] text-[#8a8779]">
            Separate IDs with commas, spaces or new lines. Up to {MAX_EVIDENCE_CONTRACTS};
            duplicates count once.
          </p>
          <button
            type="submit"
            className="min-h-11 justify-self-start border border-[#1f1d19] bg-[#1a1816] px-4 py-2 text-[11px] uppercase tracking-[0.22em] text-[#f5f4ee] transition-colors hover:border-[#8b1a1a] hover:bg-[#8b1a1a]"
            style={MONO}
          >
            Show evidence
          </button>
        </form>

        {view?.kind === 'message' && (
          <section
            role="alert"
            className="border border-[#5c4a1f] bg-[#14110a] px-6 py-5"
            data-testid="evidence-message"
          >
            <h2 className="text-[14px] font-medium text-[#f5f4ee]">{view.title}</h2>
            <p className="mt-2 break-words text-[14px] leading-[1.7] text-[#b8b5a8]">{view.text}</p>
          </section>
        )}

        {view?.kind === 'rows' && (
          <section aria-label={`Evidence for @${view.handle}`} data-testid="evidence-rows">
            <p className="mb-6 text-[13px] text-[#c9a35b]">{EVIDENCE_DISCLAIMER}</p>
            <ul className="divide-y divide-[#1f1d19] border-y border-[#1f1d19]">
              {view.rows.map((row) => (
                <li
                  key={row.address}
                  className="border-l-2 border-[#5c4a1f] px-5 py-4"
                  data-testid="evidence-row"
                >
                  <CopyAddress
                    address={row.address}
                    display={row.address}
                    shortDisplay={truncateMiddle(row.address, 10, 8)}
                    label="contract address"
                    copiedLabel="Contract address copied"
                  />
                  <dl className="mt-3 grid gap-x-6 gap-y-2 text-[13px] leading-[1.7] text-[#b8b5a8] md:grid-cols-[9rem_1fr]">
                    <dt
                      className="text-[10px] uppercase tracking-[0.22em] text-[#8a8779]"
                      style={MONO}
                    >
                      Deployed by
                    </dt>
                    <dd>{row.deployed}</dd>
                    <dt
                      className="text-[10px] uppercase tracking-[0.22em] text-[#8a8779]"
                      style={MONO}
                    >
                      Source check
                    </dt>
                    <dd>
                      <span className="block">{row.verification.text}</span>
                      <a
                        href={row.verification.href}
                        className={`inline-flex min-h-11 items-center ${LINK}`}
                      >
                        See the verdict →
                      </a>
                    </dd>
                    <dt
                      className="text-[10px] uppercase tracking-[0.22em] text-[#8a8779]"
                      style={MONO}
                    >
                      Usage
                    </dt>
                    <dd>{row.activity}</dd>
                  </dl>
                  {row.notes.length > 0 && (
                    <ul className="mt-3 list-disc pl-5 text-[12px] leading-[1.7] text-[#8a8779]">
                      {row.notes.map((note) => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
    </div>
  );
}
