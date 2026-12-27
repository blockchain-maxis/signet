/**
 * `GET /api/v1/badge/contract/{address}.svg` (#1184): how a contract's live
 * code was checked against its source.
 *
 * The WASM hash is always read live, so an upgrade changes the badge, and only
 * signed attestations of that hash count. A signed mismatch wins over
 * everything; otherwise the strongest method that matched does. The words
 * never say "verified" alone: the badge names what was checked, not a verdict
 * on the contract.
 *
 * Rendering, caching and the rate limit are the handle badge's (`badge.ts`).
 */
import { ContractNotFound } from '@signet/spec';
import { fetchWasmHash, type WasmHashResult } from '@signet/spec/fetch';
import { normalizeNetwork, type Network } from '@signet/types';
import { StrKey } from '@stellar/stellar-sdk';
import { ALLOW_HTTP, SOROBAN_RPC_URL, STELLAR_NETWORK } from '../../chain.ts';
import {
  getVerification,
  type VerificationAttestationItem,
  type VerifyResult,
} from '../../verification/verify.ts';
import {
  BADGE_TONES,
  badgeAllowed,
  badgeResponse,
  badgeStyle,
  handleFromFile,
  renderBadge,
  short,
  type BadgeColors,
  type BadgeContent,
  type BadgeRouteContext,
} from './badge.ts';

export type ContractBadgeState =
  | 'source-rebuilt'
  | 'build-attested'
  | 'source-submitted'
  | 'mismatch'
  | 'unverified'
  | 'unavailable';

/** The accent is for the two strongest states only. */
export const CONTRACT_BADGE_COLORS: BadgeColors<ContractBadgeState> = {
  'source-rebuilt': BADGE_TONES.accent,
  'build-attested': BADGE_TONES.accent,
  'source-submitted': BADGE_TONES.neutral,
  mismatch: BADGE_TONES.neutral,
  unverified: BADGE_TONES.neutral,
  unavailable: BADGE_TONES.grey,
};

const signers = (n: number) => `${n} ${n === 1 ? 'signer' : 'signers'}`;

/** What each method says when it matched, strongest first. */
const MATCHES: ReadonlyArray<{
  method: VerificationAttestationItem['method'];
  state: ContractBadgeState;
  message: (signerCount: number) => string;
}> = [
  {
    method: 'Sep58Rebuild',
    state: 'source-rebuilt',
    message: (n) => `rebuilt from source · ${signers(n)}`,
  },
  {
    method: 'Sep55Attestation',
    state: 'build-attested',
    message: () => 'GitHub build attested',
  },
  {
    method: 'OutOfBand',
    state: 'source-submitted',
    message: (n) => `source submitted · ${signers(n)}`,
  },
];

export interface ContractBadgeDeps {
  network?: Network;
  liveWasmHash?: (address: string) => Promise<WasmHashResult>;
  loadVerification?: (wasmHash: string) => Promise<VerifyResult>;
  rateLimit?: (key: string) => Promise<{ ok: boolean }>;
}

type Verdict = Pick<BadgeContent<ContractBadgeState>, 'state' | 'message'>;

const UNVERIFIED: Verdict = { state: 'unverified', message: 'not verified' };
const UNAVAILABLE: Verdict = { state: 'unavailable', message: 'status unavailable' };

/** The state the signed attestations of one WASM hash add up to. */
export function verdictFromAttestations(
  attestations: readonly VerificationAttestationItem[],
): Verdict {
  const signed = attestations.filter((a) => a.signed && a.method !== 'UpgradeCheck');
  if (signed.some((a) => a.result === 'Mismatch')) {
    return { state: 'mismatch', message: 'code does not match source' };
  }
  for (const { method, state, message } of MATCHES) {
    const matched = signed.filter((a) => a.method === method && a.result === 'Verified');
    if (matched.length > 0) {
      return { state, message: message(new Set(matched.map((a) => a.verifier.address)).size) };
    }
  }
  return UNVERIFIED;
}

function readLiveWasmHash(address: string): Promise<WasmHashResult> {
  return fetchWasmHash(address, {
    network: STELLAR_NETWORK,
    rpcUrl: SOROBAN_RPC_URL,
    allowHttp: ALLOW_HTTP,
    signal: AbortSignal.timeout(6_000),
  });
}

async function readVerdict(address: string, deps: ContractBadgeDeps): Promise<Verdict> {
  try {
    const live = await (deps.liveWasmHash ?? readLiveWasmHash)(address);
    // An asset contract has no code of its own to check.
    if (live.type !== 'wasm') return UNVERIFIED;
    const result = await (deps.loadVerification ?? getVerification)(live.wasmHash);
    // With no registry configured nobody was asked, which is not "not verified".
    if (!result.ok || !result.data.registry) return UNAVAILABLE;
    return verdictFromAttestations(result.data.attestations);
  } catch (error) {
    return error instanceof ContractNotFound ? UNVERIFIED : UNAVAILABLE;
  }
}

/** The network `?network=` names, or null when it names none. */
function parseNetwork(raw: string): Network | null {
  try {
    return normalizeNetwork(raw);
  } catch {
    return null;
  }
}

/** What the badge for this contract says. */
export async function getContractBadgeContent(
  rawAddress: string,
  options: { network?: string | null } = {},
  deps: ContractBadgeDeps = {},
): Promise<BadgeContent<ContractBadgeState>> {
  const own = deps.network ?? STELLAR_NETWORK;
  const asked = options.network ? parseNetwork(options.network) : own;
  // The segment names the network asked about, or this one when that is not a network.
  const network = asked ?? own;
  const address = rawAddress.trim();
  // A malformed address, bad checksum included, is never looked up or echoed.
  if (!StrKey.isValidContract(address)) {
    return { ...UNVERIFIED, network, title: `Signet: not verified (${network})` };
  }
  // This deployment reads one network, so it has no answer about another.
  const verdict = asked === own ? await readVerdict(address, deps) : UNAVAILABLE;
  return {
    ...verdict,
    network,
    title: `Signet: contract ${short(address)}: ${verdict.message} (${network})`,
  };
}

/** The route's handler. Every answer is a 200 badge, or a 304. */
export function contractBadgeHandler(deps: ContractBadgeDeps = {}) {
  return async (req: Request, ctx: BadgeRouteContext): Promise<Response> => {
    const url = new URL(req.url);
    const network = deps.network ?? STELLAR_NETWORK;
    const address = handleFromFile((await ctx.params).file);
    // Over the limit is still an image: grey, and not cached.
    const content: BadgeContent<ContractBadgeState> = (await badgeAllowed(req, deps.rateLimit))
      ? await getContractBadgeContent(
          address ?? '',
          { network: url.searchParams.get('network') },
          deps,
        )
      : { ...UNAVAILABLE, network, title: `Signet: status unavailable on ${network}` };
    const svg = renderBadge(content, badgeStyle(url), CONTRACT_BADGE_COLORS);
    return badgeResponse(req, svg, content.state);
  };
}
