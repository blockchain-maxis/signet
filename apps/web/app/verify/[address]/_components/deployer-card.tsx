import Link from 'next/link';
import { buildDeployerModel, type DeployerProvenance } from '../../../../lib/verify/deployer-model';
import { SectionLabel } from '../../../p/[handle]/_components/section-label';
import { CopyAddress } from '../../../p/[handle]/copy-address';

const MONO = { fontFamily: 'var(--font-mono)' } as const;
const LINK =
  'text-[#e05a4b] underline-offset-4 transition-colors hover:text-[#f0806f] hover:underline';

/** Who deployed the contract, for the `deployer-card` slot on `/verify/{address}` (#1166). */
export function DeployerCard({ provenance }: { provenance: DeployerProvenance }) {
  const { headline, handle, wallet, link, others, activity } = buildDeployerModel(provenance);

  return (
    <section data-slot="deployer-card" className="space-y-6 border border-[#26231d] p-6">
      <SectionLabel as="h2">Deployer</SectionLabel>

      <div className="space-y-2">
        <p className="text-lg text-[#f5f4ee]">
          {headline}
          {handle && (
            <>
              {' '}
              <Link href={handle.href} className={LINK}>
                {handle.label}
              </Link>
            </>
          )}
        </p>
        {wallet && (
          <CopyAddress address={wallet.address} display={wallet.display} label="deployer wallet" />
        )}
        {link && (
          <p className="text-sm text-[#b8b5a8]">
            <span aria-hidden="true">{link.marker}</span> Wallet link: {link.label}.{' '}
            {link.description}
          </p>
        )}
      </div>

      {others && (
        <div className="space-y-2">
          <h3 className="text-sm text-[#f5f4ee]">Other contracts from this wallet</h3>
          {others.rows.length > 0 && (
            <ul className="space-y-1">
              {others.rows.map((row) => (
                <li
                  key={row.address}
                  className="flex flex-wrap justify-between gap-x-4 text-[13px]"
                  style={MONO}
                >
                  <Link href={row.href} title={row.address} className={LINK}>
                    {row.display}
                  </Link>
                  {row.deployed && <span className="text-[#8a8779]">deployed {row.deployed}</span>}
                </li>
              ))}
            </ul>
          )}
          {others.more && (
            <p className="text-sm text-[#b8b5a8]">
              {others.more.href ? (
                <Link href={others.more.href} className={LINK}>
                  {others.more.label}
                </Link>
              ) : (
                others.more.label
              )}
            </p>
          )}
          {others.note && <p className="text-sm text-[#b8b5a8]">{others.note}</p>}
        </div>
      )}

      <div className="space-y-2">
        <h3 className="text-sm text-[#f5f4ee]">Recent activity</h3>
        <ul className="space-y-1 text-sm text-[#b8b5a8]">
          {activity.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}
