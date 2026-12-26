import type { CardText } from '@/lib/verify/card-text';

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

/** The 1200×630 card for a verdict link. Every headline fits it (#1199). */
export function VerdictCard({ text }: { text: CardText }) {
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
        <div
          style={{
            // Only a headline naming a long GitHub repository is over 80 characters.
            fontSize: text.headline.length > 80 ? 40 : 56,
            fontWeight: 700,
            letterSpacing: -1,
            lineHeight: 1.1,
            wordBreak: 'break-word',
          }}
        >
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
