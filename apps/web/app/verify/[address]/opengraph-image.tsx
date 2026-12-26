import { ImageResponse } from 'next/og';
import { loadCardInput } from '@/lib/verify/card-data';
import { selectCardText, type CardText } from '@/lib/verify/card-text';

export const runtime = 'nodejs';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = 'Who built this Stellar contract, from Signet';

const frame = {
  height: '100%',
  width: '100%',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'space-between',
  background: '#0a0908',
  color: '#f5f4ee',
  padding: '72px',
  fontFamily: 'monospace',
} as const;

function Brand({ label }: { label: string }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        fontSize: 28,
        letterSpacing: 4,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ width: 18, height: 18, borderRadius: 9, background: '#8b1a1a' }} />
        SIGNET
      </div>
      <div style={{ fontSize: 22, color: '#5e5b51', letterSpacing: 2 }}>{label}</div>
    </div>
  );
}

function Card({ text }: { text: CardText }) {
  if (text.kind === 'generic') {
    return (
      <div style={frame}>
        <Brand label="SOURCE CHECK" />
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ fontSize: 72, fontWeight: 700, letterSpacing: -2, lineHeight: 1.05 }}>
            {text.title}
          </div>
          <div style={{ fontSize: 28, color: '#8a8779', marginTop: 24 }}>{text.subtitle}</div>
        </div>
        <div style={{ display: 'flex', fontSize: 22, color: '#5e5b51', letterSpacing: 2 }}>
          signet.dev/verify
        </div>
      </div>
    );
  }
  return (
    <div style={frame}>
      <Brand label="SOURCE CHECK" />
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ fontSize: 56, fontWeight: 700, letterSpacing: -1, lineHeight: 1.1 }}>
          {text.headline}
        </div>
        <div style={{ fontSize: 32, color: '#8a8779', marginTop: 24 }}>{text.address}</div>
        {text.deployedBy ? (
          <div style={{ fontSize: 28, color: '#b8b5a8', marginTop: 8 }}>{text.deployedBy}</div>
        ) : null}
      </div>
      <div style={{ display: 'flex', fontSize: 26, color: '#b8b5a8' }}>{text.signedVerifiers}</div>
    </div>
  );
}

/**
 * The shared-link card for `/verify/{address}` (#1171). The text comes from
 * `selectCardText`; a failed or partial load draws the generic card, and
 * this route never throws.
 */
export default async function OgImage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  let text: CardText;
  try {
    text = selectCardText(address, await loadCardInput(address));
  } catch {
    text = selectCardText(address, { kind: 'unavailable' });
  }
  return new ImageResponse(<Card text={text} />, size);
}
