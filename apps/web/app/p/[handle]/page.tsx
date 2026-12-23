import type { Metadata } from 'next';
import { Suspense } from 'react';
import { notFound, permanentRedirect } from 'next/navigation';
import { SectionLabel } from './_components/section-label';
import {
  DeployedContracts,
  DeployedContractsSkeleton,
  OnChainActivity,
  OnChainActivitySkeleton,
  PartialRecordNote,
  truncate,
} from './_components/profile-sections';
import { SiteFooter } from './_components/site-footer';
import { SiteNav } from './_components/site-nav';
import { isValidHandle } from '@/lib/profiles';
import { getCachedProfile } from '@/lib/profile-cache';
import { loadProfileSections } from '@/lib/profile-page';
import { getProfileState } from '@/lib/profile-state';
import { STELLAR_EXPLORER, STELLAR_NETWORK_NAME } from '@/lib/network';
import { CopyAddress } from './copy-address';
import { RestoreBinding } from '@/components/restore-binding';
import { REGISTRY_CONTRACT_ID } from '@/lib/chain';
import { renderTimingReport } from '@/lib/server/timing';
import { after } from 'next/server';

// Rendered per request. The root layout reads request headers for the CSP
// nonce, so no route can be statically pre-rendered anyway, and handles are
// claimed on-chain continuously. Declaring it explicitly matters: a dynamic
// segment with no build-time params would otherwise be treated as ISR, where
// the layout's `headers()` call turns every profile render into a 500 instead
// of a page (or a clean 404 for an unknown handle).
export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ handle: string }>;
}): Promise<Metadata> {
  const { handle } = await params;
  if (handle.toLowerCase() !== handle && isValidHandle(handle.toLowerCase())) {
    permanentRedirect(`/p/${handle.toLowerCase()}`);
  }

  const profile = await getCachedProfile(handle);
  if (!profile) {
    return {
      title: 'Profile not found · Signet',
      description: 'Profile not found.',
      openGraph: {
        title: 'Profile not found · Signet',
        description: 'Profile not found.',
      },
      twitter: {
        title: 'Profile not found · Signet',
        description: 'Profile not found.',
      },
    };
  }

  const title =
    profile.name && profile.name.toLowerCase() !== handle.toLowerCase()
      ? `${profile.name} (@${handle}) · Signet`
      : `${handle} · Signet`;
  const description =
    profile.bio || `On-chain record of contracts deployed and Soroban activity for ${handle}.`;

  return {
    title,
    description,
    alternates: {
      canonical: `/p/${handle}`,
    },
    openGraph: {
      title,
      description,
      url: `/p/${handle}`,
      type: 'profile',
    },
    twitter: {
      title,
      description,
    },
  };
}

export default async function ProfilePage({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;

  if (handle.toLowerCase() !== handle && isValidHandle(handle.toLowerCase())) {
    permanentRedirect(`/p/${handle.toLowerCase()}`);
  }

  after(renderTimingReport('/p/[handle]'));
  // Resolve the handle before any boundary: `notFound()` must run before the
  // first byte is sent, or an unknown handle would stream as a soft 404.
  const profile = await getCachedProfile(handle);
  if (!profile) notFound();

  // Live, archived or no wallet: shared with the social card (#896).
  const state = getProfileState(profile);
  // An archived binding has no wallet, so nothing below it is read (#896).
  // Otherwise the reads start now and each section streams in as it lands.
  const sections = state === 'archived' ? null : loadProfileSections(handle, profile);

  return (
    <div className="relative min-h-screen bg-[#0a0908] text-[#f5f4ee]">
      {/* Grain */}
      <div
        className="pointer-events-none fixed inset-0 z-30 opacity-[0.07] mix-blend-overlay"
        style={{
          backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='240' viewBox='0 0 240 240'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")`,
        }}
        aria-hidden="true"
      />

      {/* Nav — shared with the contract sub-route (#445) */}
      <SiteNav />

      {/* Header */}
      <header className="relative z-10 border-b border-[#1f1d19] px-8 py-16 md:px-14 md:py-20">
        <div className="max-w-5xl">
          <div
            className="text-[11px] uppercase tracking-[0.26em] text-[var(--text-muted)]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            {`Profile · Stellar ${STELLAR_NETWORK_NAME}`}
          </div>

          <h1
            className="mt-5 text-[56px] font-bold leading-[0.96] tracking-[-0.025em] text-[#f5f4ee] md:text-[88px]"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            {profile.name}
          </h1>

          <div
            className="mt-3 text-[14px] uppercase tracking-[0.18em] text-[var(--text-muted)]"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            @{handle}
          </div>

          {profile.bio && (
            <p className="mt-5 max-w-[560px] text-[16px] leading-[1.6] text-[#8a8779]">
              {profile.bio}
            </p>
          )}

          <div className="mt-7 flex items-center gap-3">
            {state === 'archived' ? (
              <span className="inline-flex items-center gap-2 border border-amber-900/60 bg-amber-950/20 px-3 py-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                <span
                  className="text-[10px] uppercase tracking-[0.22em] text-amber-300"
                  style={{ fontFamily: 'var(--font-mono)' }}
                >
                  Archived on-chain · Identity Registry
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-2 border border-emerald-800 bg-emerald-950/30 px-3 py-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                <span
                  className="text-[10px] uppercase tracking-[0.22em] text-emerald-400"
                  style={{ fontFamily: 'var(--font-mono)' }}
                >
                  Bound on-chain · Identity Registry
                </span>
              </span>
            )}
          </div>
        </div>
      </header>

      <div className="relative z-10 mx-auto max-w-5xl px-8 py-16 md:px-14">
        {/* An archived binding has no wallet to show, so its wallet, contracts
            and activity are hidden rather than rendered empty (#896). */}
        {sections && (
          <>
            {/* Wallet */}
            <section className="mb-16">
              <SectionLabel>Linked wallet</SectionLabel>
              <div className="mt-6 border border-[#1f1d19]">
                <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
                  <CopyAddress address={profile.wallet} display={truncate(profile.wallet, 8, 6)} />
                  {profile.wallet && (
                    <a
                      href={`https://stellar.expert/explorer/${STELLAR_EXPLORER}/account/${profile.wallet}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[10px] uppercase tracking-[0.2em] text-[var(--text-accent)] transition-colors hover:text-[var(--text-accent)]"
                      style={{ fontFamily: 'var(--font-mono)' }}
                    >
                      Stellar Expert ↗
                    </a>
                  )}
                </div>
              </div>
            </section>

            <Suspense fallback={<DeployedContractsSkeleton />}>
              <DeployedContracts handle={handle} data={sections.contracts} />
            </Suspense>

            <Suspense fallback={<OnChainActivitySkeleton />}>
              <OnChainActivity
                handle={handle}
                wallet={profile.wallet}
                operations={sections.operations}
                stats={sections.stats}
              />
            </Suspense>
          </>
        )}

        {/* Verification footer */}
        <section className="pb-10">
          <SectionLabel>Verification</SectionLabel>
          <div className="mt-6 border border-[#1f1d19] px-6 py-6">
            {state === 'archived' ? (
              <p
                className="max-w-[680px] text-[13px] leading-[1.7] text-[var(--text-muted)]"
                style={{ fontFamily: 'var(--font-mono)' }}
              >
                This handle&apos;s binding is{' '}
                <strong className="text-amber-300">archived on-chain</strong>. The binding still
                exists in the Identity Registry on Stellar {STELLAR_NETWORK_NAME}, but its ledger
                entry has expired, so it no longer resolves to a wallet until it is restored.
              </p>
            ) : (
              <p
                className="max-w-[680px] text-[13px] leading-[1.7] text-[var(--text-muted)]"
                style={{ fontFamily: 'var(--font-mono)' }}
              >
                This handle is <strong className="text-[#8a8779]">bound on-chain</strong> — the
                handle→wallet binding above was read live from the Identity Registry contract on
                Stellar {STELLAR_NETWORK_NAME}, not curated. Any Soroban invocations listed come
                from the indexed ledger and are independently verifiable on Stellar Expert.
                {sections && (
                  <Suspense fallback={null}>
                    <PartialRecordNote operations={sections.operations} stats={sections.stats} />
                  </Suspense>
                )}
              </p>
            )}
            {state === 'archived' && (
              <div className="mt-6">
                <RestoreBinding handle={handle} registryContract={REGISTRY_CONTRACT_ID} />
              </div>
            )}
            <a
              href="/how-it-works"
              className="mt-4 inline-block text-[10px] uppercase tracking-[0.22em] text-[var(--text-accent)] transition-colors hover:text-[var(--text-accent)]"
              style={{ fontFamily: 'var(--font-mono)' }}
            >
              How Signet works ↗
            </a>
          </div>
        </section>
      </div>

      {/* Footer — shared with the contract sub-route (#445) */}
      <SiteFooter />
    </div>
  );
}
