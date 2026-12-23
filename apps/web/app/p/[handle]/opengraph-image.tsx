import { ImageResponse } from 'next/og';
import {
  getProfile,
  getOperationsResult,
  getProfileStats,
  formatCount,
  formatStatsWindow,
} from '@/lib/profiles';
import { getProfileContracts } from '@/lib/profile-contracts';
import { getProfileState } from '@/lib/profile-state';

export const runtime = 'nodejs';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

// Social card for a profile — makes the "citable record" actually shareable.
// Uses system fonts only (no network fetch) so it renders in any build env.
export default async function OgImage({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  const profile = await getProfile(handle);
  const result = profile ? await getOperationsResult(handle) : null;
  const stats = result ? await getProfileStats(handle, result.operations) : null;
  const state = profile ? getProfileState(profile) : 'no-wallet';
  const deployed = profile && state !== 'archived' ? await getProfileContracts(handle) : null;
  // `none` means no layer answered, which is not the same as zero contracts.
  const contractCount =
    deployed && deployed.source !== 'none'
      ? formatCount(deployed.contracts.length, deployed.truncated)
      : '—';
  // A capped record renders as "412+" rather than "412": the card is the most
  // widely reshared surface, so it must not state a lower bound as a total.
  // Aggregated stats are exact for their represented scope even when the
  // operation list was capped. A non-null retention window is printed on the
  // card so those values are never mistaken for lifetime totals.
  const truncated = (result?.truncated ?? false) && !(stats?.exact ?? false);
  const statsWindow = formatStatsWindow(stats?.retentionWindowDays ?? null);
  const name = profile?.name ?? handle;

  return new ImageResponse(
    (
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 28, letterSpacing: 4 }}>
          <div style={{ width: 18, height: 18, borderRadius: 9, background: '#8b1a1a' }} />
          SIGNET
        </div>

        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ fontSize: 88, fontWeight: 700, letterSpacing: -2 }}>{name}</div>
          <div style={{ fontSize: 30, color: '#8a8779', marginTop: 8 }}>{`@${handle}`}</div>
        </div>

        {state === 'archived' ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', marginTop: 'auto' }}>
            <div style={{ fontSize: 48, fontWeight: 700, color: '#f5f4ee', marginBottom: 16 }}>
              Binding archived
            </div>
            <div style={{ fontSize: 24, color: '#8a8779', textAlign: 'center', maxWidth: 800 }}>
              This handle&apos;s on-chain binding has expired. It can be restored
              through the Identity Registry.
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 56, fontSize: 22, color: '#b8b5a8' }}>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ fontSize: 56, color: '#f5f4ee' }}>{contractCount}</span>
              <span style={{ color: '#5e5b51' }}>CONTRACTS DEPLOYED</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ fontSize: 56, color: '#f5f4ee' }}>
                {formatCount(stats?.invocations ?? 0, truncated)}
              </span>
              <span style={{ color: '#5e5b51' }}>
                {statsWindow ? `INVOCATIONS · ${statsWindow.toUpperCase()}` : 'INVOCATIONS'}
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span style={{ fontSize: 56, color: '#f5f4ee' }}>
                {formatCount(stats?.uniqueFunctions ?? 0, truncated)}
              </span>
              <span style={{ color: '#5e5b51' }}>
                {statsWindow ? `FUNCTIONS · ${statsWindow.toUpperCase()}` : 'FUNCTIONS'}
              </span>
            </div>
          </div>
        )}
      </div>
    ),
    size,
  );
}
