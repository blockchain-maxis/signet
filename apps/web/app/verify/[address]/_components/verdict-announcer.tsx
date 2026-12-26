'use client';

import { useEffect, useState } from 'react';

/**
 * Reads the verdict out once, when the page is ready (#1174). The region is in
 * the page empty and only its text changes: one that mounts together with its
 * text is frequently missed by screen readers.
 */
export function VerdictAnnouncer({ headline }: { headline: string }) {
  const [message, setMessage] = useState('');
  useEffect(() => setMessage(headline), [headline]);

  return (
    <p role="status" aria-live="polite" className="sr-only" data-testid="verdict-announcer">
      {message}
    </p>
  );
}
