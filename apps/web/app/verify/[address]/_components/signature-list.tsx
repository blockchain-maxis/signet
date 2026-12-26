import { CopyAddress } from '@/app/p/[handle]/copy-address';
import { buildSignatureRows, type VerifySignaturePayload } from '@/lib/verify/attestation-rows';

const MONO = { fontFamily: 'var(--font-mono)' } as const;

const LINK =
  'inline-flex min-h-11 min-w-11 items-center text-[#e05a4b] transition-colors hover:text-[#f0806f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#e05a4b] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0908]';

/** On a phone the table reads as a card per signature, and each cell carries its own label. */
const CELL = 'block py-2 lg:table-cell lg:px-3 lg:py-3';

function Label({ children }: { children: string }) {
  return (
    <span className="mb-1 block text-[10px] uppercase tracking-[0.22em] text-[#8a8779] lg:hidden">
      {children}
    </span>
  );
}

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
      {/* The roles are spelled out because `display: block` drops them in some browsers. */}
      <table
        role="table"
        className="block w-full border-collapse text-left text-[13px] text-[#b8b5a8] lg:table"
        style={MONO}
      >
        <caption className="sr-only">Signed verifier results for this code</caption>
        <thead role="rowgroup" className="hidden lg:table-header-group">
          <tr role="row" className="border-b border-[#1f1d19]">
            {COLUMNS.map((column) => (
              <th
                key={column}
                scope="col"
                role="columnheader"
                className="px-3 py-2 text-[10px] font-normal uppercase tracking-[0.22em] text-[#8a8779]"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup" className="block space-y-4 lg:table-row-group lg:space-y-0">
          {rows.map((row) => (
            <tr
              key={row.key}
              role="row"
              className="block border border-[#1f1d19] px-4 py-2 align-top lg:table-row lg:border-0 lg:border-b lg:p-0"
              data-testid="signature-row"
            >
              <td role="cell" className={CELL}>
                <Label>Verifier</Label>
                <span className="flex flex-col items-start">
                  {row.verifier.profileHref ? (
                    <a href={row.verifier.profileHref} className={LINK}>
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
                </span>
              </td>
              <td role="cell" className={`${CELL} text-[#f5f4ee]`}>
                <Label>Method</Label>
                {row.method}
              </td>
              <td role="cell" className={CELL}>
                <Label>Result</Label>
                <span className="text-[#f5f4ee]">{row.result}</span>
                {row.reason && <span className="mt-1 block">{row.reason}</span>}
              </td>
              <td role="cell" className={CELL}>
                <Label>Source</Label>
                {row.source?.kind === 'github' && (
                  <span className="flex flex-wrap items-center gap-x-2">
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
                        <span>at</span>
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
                  <CopyAddress
                    address={row.sourceSha256.full}
                    display={`sha256 ${row.sourceSha256.display}`}
                    label="source checksum"
                    copiedLabel="Source checksum copied"
                  />
                )}
              </td>
              <td role="cell" className={row.buildImage ? CELL : 'hidden lg:table-cell'}>
                {row.buildImage ? (
                  <>
                    <Label>Build image</Label>
                    <CopyAddress
                      address={row.buildImage.full}
                      display={row.buildImage.display}
                      label="build image"
                      copiedLabel="Build image copied"
                    />
                  </>
                ) : null}
              </td>
              <td role="cell" className={CELL}>
                <Label>Signed</Label>
                <span className="block">{row.signedAt}</span>
                {row.tx === null ? (
                  <span className="block text-[#8a8779]">Signing transaction not indexed</span>
                ) : row.tx.url ? (
                  <a href={row.tx.url} target="_blank" rel="noopener noreferrer" className={LINK}>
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
