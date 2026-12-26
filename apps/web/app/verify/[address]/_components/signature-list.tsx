import { CopyAddress } from '@/app/p/[handle]/copy-address';
import { buildSignatureRows, type VerifySignaturePayload } from '@/lib/verify/attestation-rows';

const MONO = { fontFamily: 'var(--font-mono)' } as const;

const LINK =
  'text-[#e05a4b] transition-colors hover:text-[#f0806f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]';

const COLUMNS = ['Verifier', 'Method', 'Result', 'Source', 'Build image', 'Signed'] as const;

/**
 * The verdict page's signature list (#1164): one row per signed attestation,
 * each linked to the transaction that signed it, so a verdict can be checked
 * rather than taken on Signet's word. Server component; the only client code
 * is the copy button. The labelling and ordering rules live in
 * `lib/verify/attestation-rows.ts`.
 */
export function SignatureList({ payload }: { payload: VerifySignaturePayload }) {
  const rows = buildSignatureRows(payload);

  if (rows.length === 0) {
    return (
      <p className="text-[13px] text-[#b8b5a8]" data-testid="signature-list-empty">
        No verifier has signed a result for this code yet.
      </p>
    );
  }

  return (
    <div className="overflow-x-auto" data-testid="signature-list">
      <table className="w-full border-collapse text-left text-[13px] text-[#b8b5a8]" style={MONO}>
        <caption className="sr-only">Signed verifier results for this code</caption>
        <thead>
          <tr className="border-b border-[#1f1d19]">
            {COLUMNS.map((column) => (
              <th
                key={column}
                scope="col"
                className="px-3 py-2 text-[10px] font-normal uppercase tracking-[0.22em] text-[#8a8779]"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.key}
              className="border-b border-[#1f1d19] align-top"
              data-testid="signature-row"
            >
              <td className="px-3 py-3">
                {row.verifier.profileHref ? (
                  <a href={row.verifier.profileHref} className={`block ${LINK}`}>
                    @{row.verifier.handle}
                  </a>
                ) : (
                  <span className="block text-[#f5f4ee]">Unnamed verifier</span>
                )}
                <CopyAddress
                  address={row.verifier.address}
                  display={row.verifier.display}
                  label="verifier address"
                  copiedLabel="Verifier address copied"
                />
              </td>
              <td className="px-3 py-3 text-[#f5f4ee]">{row.method}</td>
              <td className="px-3 py-3">
                <span className="text-[#f5f4ee]">{row.result}</span>
                {row.reason && <span className="mt-1 block">{row.reason}</span>}
              </td>
              <td className="px-3 py-3">
                {row.source?.kind === 'github' && (
                  <span className="block">
                    <a
                      href={row.source.repoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={LINK}
                    >
                      {row.source.repo}
                    </a>
                    {row.source.commit && row.source.commitUrl && (
                      <>
                        {' at '}
                        <a
                          href={row.source.commitUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={row.source.commit.full}
                          className={LINK}
                        >
                          {row.source.commit.display}
                        </a>
                      </>
                    )}
                  </span>
                )}
                {row.source?.kind === 'text' && (
                  <span className="block break-all">{row.source.text}</span>
                )}
                {row.sourceSha256 && (
                  <span className="mt-1 block text-[#8a8779]" title={row.sourceSha256.full}>
                    sha256 {row.sourceSha256.display}
                  </span>
                )}
              </td>
              <td className="px-3 py-3">
                {row.buildImage ? (
                  <span title={row.buildImage.full}>{row.buildImage.display}</span>
                ) : null}
              </td>
              <td className="px-3 py-3">
                <span className="block">{row.signedAt}</span>
                {row.tx === null ? (
                  <span className="block text-[#8a8779]">Signing transaction not indexed</span>
                ) : row.tx.url ? (
                  <a
                    href={row.tx.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex min-h-11 items-center ${LINK}`}
                  >
                    View signing transaction ↗
                  </a>
                ) : (
                  <span className="block break-all text-[#8a8779]" title={row.tx.hash}>
                    tx {row.tx.hash}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
