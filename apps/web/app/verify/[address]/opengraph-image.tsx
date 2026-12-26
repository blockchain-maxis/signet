import { ImageResponse } from 'next/og';
import { loadCardInput } from '@/lib/verify/card-data';
import { selectCardText, type CardText } from '@/lib/verify/card-text';
import { VerdictCard } from './_components/verdict-card';

export const runtime = 'nodejs';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = 'Who built this Stellar contract, from Signet';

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
  return new ImageResponse(<VerdictCard text={text} />, size);
}
