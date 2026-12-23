import { normalizeNetwork } from '@signet/types';
import type { AttributedContract } from '@/lib/contract-attribution';
import { buildHeaderModel, truncateMiddle } from '@/lib/contract-header';
import { describeUpgrades } from '@/lib/contract-upgrades';
import { STELLAR_NETWORK } from '@/lib/chain';
import { loadIndexedAsOf, loadLiveInstance } from '@/lib/server/contract-header-source';
import { loadWasmVersions } from '@/lib/server/contract-overview-source';
import { CopyAddress } from '../../../copy-address';
import { ExternalLink } from '../external-link';

const MONO = { fontFamily: 'var(--font-mono)' } as const;

const LINK =
  'text-[#e05a4b] transition-colors hover:text-[#f0806f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-x-8 gap-y-1 py-3 md:grid-cols-[9rem_1fr]">
      <dt className="text-[10px] uppercase tracking-[0.22em] text-[#8a8779]">{label}</dt>
      <dd className="min-w-0 text-[13px] leading-[1.7] text-[#b8b5a8]">{children}</dd>
    </div>
  );
}

/**
 * Contract header (#448, design §2.2), rendered by the layout so every tab
 * carries it. Server component: the only client code is the existing copy
 * button. The labelling rules live in `lib/contract-header.ts`.
 */
export async function ContractHeader({
  handle,
  contract,
}: {
  handle: string;
  contract: AttributedContract;
}) {
  const [live, indexedAsOf, wasmVersions] = await Promise.all([
    loadLiveInstance(contract.address, normalizeNetwork(contract.network)),
    contract.wasmHash ? loadIndexedAsOf(contract.address) : Promise.resolve(null),
    loadWasmVersions(contract.address, contract.network),
  ]);
  const upgrades = describeUpgrades(wasmVersions);
  const m = buildHeaderModel(contract, live.wasmHash, {
    handle,
    configuredNetwork: STELLAR_NETWORK,
    indexedAsOf,
    archived: live.archived,
    upgradedNote: upgrades.headerNote,
  });

  return (
    <section aria-label="Contract details" data-testid="contract-header">
      <dl className="divide-y divide-[#1f1d19] border-y border-[#1f1d19]" style={MONO}>
        <Row label="Address">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="break-all">
              <CopyAddress
                address={m.address}
                display={m.address}
                shortDisplay={truncateMiddle(m.address, 8, 6)}
              />
            </span>
            <ExternalLink
              href={m.addressUrl}
              className={`text-[10px] uppercase tracking-[0.2em] ${LINK}`}
            >
              Stellar Expert
            </ExternalLink>
          </div>
        </Row>

        <Row label="Network">
          <span
            className={`inline-block border px-2 py-0.5 text-[11px] uppercase tracking-[0.18em] ${
              m.network.mismatch
                ? 'border-[#8b1a1a] bg-[#1a0d0b] text-[#f0806f]'
                : 'border-[#2a2822] text-[#f5f4ee]'
            }`}
            data-testid="contract-network"
          >
            {m.network.value}
          </span>
          {m.network.note && (
            <p className="mt-2 text-[#f0806f]" role="status">
              {m.network.note}
            </p>
          )}
          {m.archived && (
            <div className="mt-2" data-testid="contract-archived">
              <p
                className="inline-block border border-[#8b1a1a] bg-[#1a0d0b] px-2 py-0.5 text-[11px] uppercase tracking-[0.18em] text-[#f0806f]"
                role="status"
              >
                {m.archived.label}
              </p>
              <p className="mt-2 text-[#b8b5a8]">{m.archived.note}</p>
            </div>
          )}
        </Row>

        <Row label="WASM hash">
          {m.wasm.hash ? (
            <div className="break-all text-[#f5f4ee]" data-testid="contract-wasm-hash">
              <CopyAddress
                address={m.wasm.hash}
                display={m.wasm.hash}
                shortDisplay={truncateMiddle(m.wasm.hash, 8, 8)}
                label="WASM hash"
                copiedLabel="WASM hash copied"
              />
            </div>
          ) : null}
          <p
            className={m.wasm.hash ? 'text-[#8a8779]' : 'text-[#f5f4ee]'}
            data-testid="contract-wasm-source"
          >
            {m.wasm.label}
          </p>
          {m.wasm.note && <p className="mt-1 text-[#b8b5a8]">{m.wasm.note}</p>}
          {m.wasm.upgradedNote && (
            <p className="mt-1 text-[#b8b5a8]" data-testid="contract-wasm-upgrades">
              {m.wasm.upgradedNote}
            </p>
          )}
        </Row>

        <Row label="Deploy tx">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <ExternalLink
              href={m.deployTx.url}
              title={m.deployTx.hash}
              className={`break-all ${LINK}`}
            >
              <span className="md:hidden" aria-hidden="true">
                {truncateMiddle(m.deployTx.hash, 8, 8)}
              </span>
              <span className="sr-only md:not-sr-only">{m.deployTx.hash}</span>
            </ExternalLink>
            <CopyAddress
              address={m.deployTx.hash}
              display=""
              label="deploy transaction hash"
              copiedLabel="Transaction hash copied"
            />
          </div>
        </Row>

        <Row label="Deployed">
          <time dateTime={contract.deployedAt} className="text-[#f5f4ee] tabular-nums">
            {m.deployedOn}
          </time>
        </Row>

        <Row label="Deployer">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <CopyAddress address={m.deployer.pubkey} display={m.deployer.display} />
            <ExternalLink
              href={m.deployer.url}
              className={`text-[10px] uppercase tracking-[0.2em] ${LINK}`}
            >
              Stellar Expert
            </ExternalLink>
          </div>
          {/* Plain text: the identity strip above already links the handle. */}
          <p className="mt-1 text-[#8a8779]">linked to @{m.handle}</p>
        </Row>

        <Row label="Source check">
          <a
            href={m.verify.href}
            className={`inline-flex min-h-11 items-center ${LINK}`}
            data-testid="contract-verify-link"
          >
            {m.verify.label}
          </a>
        </Row>
      </dl>
    </section>
  );
}
