import type { VerificationResponse } from '@/lib/verification/verify';
import { pageReason, recordReason, type ReasonNote } from '@/lib/verify/reasons';

const MONO = { fontFamily: 'var(--font-mono)' } as const;

function Note({ note, by }: { note: ReasonNote; by: string | null }) {
  return (
    <li className="space-y-1 border-l border-[#e05a4b] pl-4" data-testid="reason-note">
      {by ? <p className="font-mono text-xs text-[#a69f95]">{by}</p> : null}
      <p className="text-sm text-[#f5f2ed]">{note.text}</p>
      {note.action ? <p className="text-sm text-[#c8c2b9]">{note.action}</p> : null}
      <p className="text-xs text-[#a69f95]" style={MONO}>
        {note.fault ? `${note.fault} · ` : ''}code {note.code}
      </p>
    </li>
  );
}

/**
 * Why there is no match (#1165): under the headline when nothing is signed, and
 * one note per signed or reported result that is not `Verified`.
 */
export function ReasonList({ data }: { data: VerificationResponse }) {
  const signedCount = data.attestations.filter((a) => a.signed).length;
  const page =
    signedCount === 0
      ? data.unverifiedReasons.flatMap((slug) => {
          const note = pageReason(slug);
          return note ? [{ key: slug, note, by: null }] : [];
        })
      : [];
  const records = data.attestations.flatMap((a, i) => {
    const note = a.result === 'Verified' ? null : recordReason(a.result, a.reason);
    if (!note) return [];
    const who = a.verifier.handle ? `@${a.verifier.handle}` : a.verifier.name;
    return [{ key: `${i}`, note, by: a.signed ? who : `${who} (unsigned report)` }];
  });
  const notes = [...page, ...records];
  if (notes.length === 0) return null;

  return (
    <section data-slot="reasons-list" aria-label="Why there is no match">
      <ul className="space-y-5">
        {notes.map(({ key, note, by }) => (
          <Note key={key} note={note} by={by} />
        ))}
      </ul>
    </section>
  );
}
