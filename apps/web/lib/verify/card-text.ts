/**
 * What the `/verify/{address}` social card and page metadata say (#1171).
 *
 * One pure function picks the text, and the image only draws what it
 * returns. The card reuses the page's verdict model, so the headline on a
 * shared link is the headline on the page. Anything that is not a complete
 * answer from the verification loader gives the generic card: a timeout or a
 * missing registry never turns into a verdict guessed from partial data.
 * No badge, tick, seal or score.
 */

import { truncateMiddle } from '../contract-header.ts';
import { buildVerdictModel, type VerdictAttestation } from './verdict-model.ts';

export const GENERIC_CARD_TITLE = 'Check who built a Stellar contract';
export const GENERIC_CARD_SUBTITLE = 'See who verified a contract and how, on Signet.';

export interface CardAttestation extends VerdictAttestation {
  /** The verifier's account, to count distinct signers. */
  verifierAddress: string;
}

export type CardInput =
  | { kind: 'unavailable' }
  | {
      kind: 'loaded';
      wasmHash: string;
      attestations: readonly CardAttestation[];
      /** The bound handle of the deployer, when one is known. */
      deployerHandle: string | null;
    };

export type CardText =
  | { kind: 'generic'; title: string; subtitle: string }
  | {
      kind: 'verdict';
      headline: string;
      address: string;
      deployedBy: string | null;
      signedVerifiers: string;
    };

/** The address as titles and cards show it. */
export function shortAddress(address: string): string {
  return truncateMiddle(address, 8, 6);
}

/** Distinct verifiers with a signed verdict. Upgrade checks are not verdicts. */
export function countSignedVerifiers(attestations: readonly CardAttestation[]): number {
  return new Set(
    attestations
      .filter((a) => a.signed && a.method !== 'UpgradeCheck')
      .map((a) => a.verifierAddress),
  ).size;
}

function signedVerifiersLabel(n: number): string {
  if (n === 0) return 'No signed verifiers yet';
  return n === 1 ? '1 signed verifier' : `${n} signed verifiers`;
}

export function selectCardText(address: string, input: CardInput): CardText {
  if (input.kind !== 'loaded') {
    return { kind: 'generic', title: GENERIC_CARD_TITLE, subtitle: GENERIC_CARD_SUBTITLE };
  }
  const model = buildVerdictModel({ wasmHash: input.wasmHash, attestations: input.attestations });
  return {
    kind: 'verdict',
    headline: model.headline,
    address: shortAddress(address),
    deployedBy: input.deployerHandle ? `deployed by @${input.deployerHandle}` : null,
    signedVerifiers: signedVerifiersLabel(countSignedVerifiers(input.attestations)),
  };
}

/** Title and description for the page, its Open Graph and its Twitter card. */
export function verifyPageMetadata(
  address: string,
  input: CardInput,
): { title: string; description: string } {
  const text = selectCardText(address, input);
  return {
    title: `${shortAddress(address)} · source check · Signet`,
    description:
      text.kind === 'verdict' ? text.headline : `${GENERIC_CARD_TITLE}. ${GENERIC_CARD_SUBTITLE}`,
  };
}
