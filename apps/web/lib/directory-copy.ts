import type { Directory } from './directory.ts';

/** What `/handles` says when the page has no live binding to list. */
export interface DirectoryEmptyState {
  message: string;
  /** Whether to invite the visitor to claim the first handle. */
  invite: boolean;
}

export type DirectoryEmptyStateInput = Pick<
  Directory,
  'registryConfigured' | 'boundTotal' | 'source' | 'totalCandidates' | 'totalPages'
> & {
  /** The trimmed search query, or an empty string. */
  q: string;
  /** Entries on this page whose on-chain entry is archived. */
  archivedOnPage: number;
};

const plural = (n: number) => (n === 1 ? '' : 's');

/**
 * Picks the copy for a page with no live binding.
 *
 * Archived handles are checked first, because every other message would be
 * wrong over a list of them: they are recorded and restorable, not missing.
 * Only the visible page is confirmed on-chain, so with several pages the copy
 * speaks for this page only.
 */
export function directoryEmptyState({
  registryConfigured,
  boundTotal,
  source,
  totalCandidates,
  totalPages,
  q,
  archivedOnPage,
}: DirectoryEmptyStateInput): DirectoryEmptyState {
  if (!registryConfigured) {
    return { message: 'No registry is configured for this deployment.', invite: false };
  }

  if (archivedOnPage > 0) {
    const one = archivedOnPage === 1;
    const recorded = boundTotal
      ? `${boundTotal} handle${plural(boundTotal)} ${boundTotal === 1 ? 'is' : 'are'} recorded; `
      : '';
    const scope = `${q ? ` matching "${q}"` : ''}${totalPages > 1 ? ' on this page' : ''}`;
    return {
      message: `${recorded}${archivedOnPage}${scope} ${one ? 'is' : 'are'} archived (${one ? 'its' : 'their'} on-chain entry expired and can be restored).`,
      invite: false,
    };
  }

  if (boundTotal === null) {
    return { message: 'The registry is unreachable right now. Try again shortly.', invite: false };
  }
  if (q && totalCandidates === 0) {
    return { message: `No handles matching "${q}" were found.`, invite: false };
  }
  if (boundTotal === 0) {
    return { message: 'Nobody has bound a handle yet.', invite: true };
  }

  const counter = `The registry's counter records ${boundTotal} handle${plural(boundTotal)}`;
  const reason =
    source === 'events'
      ? `${boundTotal === 1 ? 'it was not' : 'none were'} claimed recently enough to appear in the event window`
      : totalPages > 1
        ? 'none of those on this page resolve right now'
        : 'none of them resolve right now';
  return {
    message: `${counter}, but ${reason}. Resolve a handle directly to confirm a live binding.`,
    invite: false,
  };
}
