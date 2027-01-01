/**
 * `GET /api/v1/evidence` data loader and HTTP handler (#1172).
 *
 * Returns objective facts per claimed contract (deployer attribution,
 * verification summary, 30-day activity, and closed-set flags) with no score,
 * rank, or pass/fail judgement.
 */

import type { Network } from '@signet/types';
import { STELLAR_NETWORK } from '../../chain.ts';
import { attributeContract } from '../../contract-attribution.ts';
import { getVerification } from '../../verification/verify.ts';
import {
  fail,
  ok,
  parseHandle,
  V1Error,
  withV1,
  type V1ErrorCode,
} from './http.ts';
import { contractProvenance } from './provenance.ts';
import { getV1ResolveHandle } from './resolve-handle.ts';
import {
  buildActivityCallers,
  CALLER_FIELD_TEXT,
  defaultAccountCreator,
  type ActivityCallers,
  type InvocationRow,
} from './evidence-callers.ts';

export { CALLER_FIELD_TEXT };
export type { ActivityCallers, InvocationRow };

export const MAX_EVIDENCE_CONTRACTS = 20;
export const EVIDENCE_CONCURRENCY = 4;

const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;

export type EvidenceFlag =
  | 'factory_created'
  | 'creator_unknown'
  | 'not_indexed'
  | 'activity_window_partial'
  | 'testnet_only'
  | 'not_deployed_by_applicant';

export const FLAG_TEXT: Readonly<Record<EvidenceFlag, string>> = {
  factory_created:
    'This contract was created by another contract (a factory), so the deployer wallet cannot be proven directly.',
  creator_unknown: 'Signet could not determine which account or contract created this contract.',
  not_indexed:
    'This contract is not indexed in the database, so 30-day activity counts are unavailable.',
  activity_window_partial:
    '30-day activity counts cover only a partial window or represent a lower bound.',
  testnet_only: 'This evidence was read from a non-mainnet network.',
  not_deployed_by_applicant:
    'The contract creator does not match any wallet bound to the applicant handle.',
};

export interface EvidenceWallet {
  address: string;
  source: string;
}

export interface EvidenceActivity {
  invocations30d: number | null;
  distinctCallers30d: number | null;
  lastActivity: string | null;
  countedSince: string | null;
  totalIsFloor: boolean;
  source: 'db' | 'none';
  callers?: ActivityCallers;
}

export interface EvidenceContractResult {
  address: string;
  deployedByApplicant: 'yes' | 'no' | 'unknown';
  attribution: { wallet: string; method: string } | null;
  deployer: { address: string | null; factoryCreated: boolean } | null;
  verification: {
    status: 'verified' | 'mismatched' | 'unverified';
    signedCount?: number;
  } | null;
  activity: EvidenceActivity;
  flags: EvidenceFlag[];
}

export interface EvidenceResponse {
  handle: string;
  network: string;
  generatedAt: string;
  wallets: EvidenceWallet[];
  contracts: EvidenceContractResult[];
}

export interface EvidenceDeps {
  resolveHandle: (handle: string) => Promise<{ wallets: EvidenceWallet[] } | null>;
  loadContract: (
    address: string,
    wallets: EvidenceWallet[],
  ) => Promise<{
    deployedByApplicant: 'yes' | 'no' | 'unknown';
    attribution: { wallet: string; method: string } | null;
    deployer: { address: string | null; factoryCreated: boolean } | null;
    verification: {
      status: 'verified' | 'mismatched' | 'unverified';
      signedCount?: number;
    } | null;
    activity: EvidenceActivity;
    /** Optional 30-day invocation rows used to compute `activity.callers` (#1188). */
    invocationRows?: readonly InvocationRow[];
  }>;
  /** Optional Horizon `create_account` creator lookup for `othersFundedByApplicant` (#1188). */
  getAccountCreator?: (account: string) => Promise<string | null>;
  network?: string;
  now?: () => Date;
  concurrency?: number;
}

export type ParseContractsResult =
  | { ok: true; contracts: string[] }
  | { ok: false; code: 'bad_request'; message: string; details: Record<string, unknown> };

export function parseContractList(raw: string | null): ParseContractsResult {
  if (!raw || !raw.trim()) {
    return {
      ok: false,
      code: 'bad_request',
      message: 'Query parameter "contracts" must list 1 to 20 contract IDs.',
      details: { parameter: 'contracts', max: MAX_EVIDENCE_CONTRACTS },
    };
  }
  const seen = new Set<string>();
  const contracts: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (!id) continue;
    if (!CONTRACT_ID_RE.test(id)) {
      return {
        ok: false,
        code: 'bad_request',
        message: `Invalid contract ID: ${id}`,
        details: { parameter: 'contracts', invalid: id },
      };
    }
    if (!seen.has(id)) {
      seen.add(id);
      contracts.push(id);
    }
  }
  if (contracts.length === 0) {
    return {
      ok: false,
      code: 'bad_request',
      message: 'Query parameter "contracts" must list 1 to 20 contract IDs.',
      details: { parameter: 'contracts', max: MAX_EVIDENCE_CONTRACTS },
    };
  }
  if (contracts.length > MAX_EVIDENCE_CONTRACTS) {
    return {
      ok: false,
      code: 'bad_request',
      message: `Too many contract IDs (maximum is ${MAX_EVIDENCE_CONTRACTS}).`,
      details: { parameter: 'contracts', max: MAX_EVIDENCE_CONTRACTS },
    };
  }
  return { ok: true, contracts };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export type EvidenceResult =
  | { ok: true; data: EvidenceResponse }
  | {
      ok: false;
      status: 400 | 404 | 503;
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };

export const NO_ACTIVITY: EvidenceActivity = {
  invocations30d: null,
  distinctCallers30d: null,
  lastActivity: null,
  countedSince: null,
  totalIsFloor: false,
  source: 'none',
};

export async function getEvidence(
  handle: string,
  rawContracts: string | null,
  deps: EvidenceDeps,
): Promise<EvidenceResult> {
  const parsed = parseContractList(rawContracts);
  if (!parsed.ok) {
    return {
      ok: false,
      status: 400,
      code: parsed.code,
      message: parsed.message,
      details: parsed.details,
    };
  }

  let profile: { wallets: EvidenceWallet[] } | null;
  try {
    profile = await deps.resolveHandle(handle);
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'unavailable',
      message: 'Handle lookup is currently unavailable.',
    };
  }

  if (!profile) {
    return {
      ok: false,
      status: 404,
      code: 'not_found',
      message: `No profile for handle '${handle}'.`,
      details: { handle },
    };
  }

  const now = (deps.now ?? (() => new Date()))();
  const network = deps.network ?? STELLAR_NETWORK;
  const thirtyDaysAgoMs = now.getTime() - 30 * 24 * 60 * 60 * 1_000;
  const concurrency = deps.concurrency ?? EVIDENCE_CONCURRENCY;

  const contracts = await mapWithConcurrency(parsed.contracts, concurrency, async (address) => {
    try {
      const item = await deps.loadContract(address, profile!.wallets);
      const flags: EvidenceFlag[] = [];
      if (item.deployer?.factoryCreated) flags.push('factory_created');
      if (!item.deployer || !item.deployer.address) flags.push('creator_unknown');
      if (item.activity.source === 'none') flags.push('not_indexed');
      if (
        item.activity.source === 'db' &&
        (item.activity.totalIsFloor ||
          (item.activity.countedSince !== null &&
            Date.parse(item.activity.countedSince) > thirtyDaysAgoMs))
      ) {
        flags.push('activity_window_partial');
      }
      if (network !== 'mainnet') flags.push('testnet_only');
      if (item.deployedByApplicant === 'no') flags.push('not_deployed_by_applicant');

      const applicantWalletAddresses = profile!.wallets.map((w) => w.address);
      let activity = item.activity;
      if (item.invocationRows && !activity.callers) {
        const callers = await buildActivityCallers(item.invocationRows, applicantWalletAddresses, {
          getCreator: deps.getAccountCreator,
        });
        activity = { ...activity, callers };
      }

      return {
        address,
        deployedByApplicant: item.deployedByApplicant,
        attribution: item.attribution,
        deployer: item.deployer,
        verification: item.verification,
        activity,
        flags,
      };
    } catch {
      const flags: EvidenceFlag[] = ['creator_unknown', 'not_indexed'];
      if (network !== 'mainnet') flags.push('testnet_only');
      return {
        address,
        deployedByApplicant: 'unknown' as const,
        attribution: null,
        deployer: null,
        verification: null,
        activity: NO_ACTIVITY,
        flags,
      };
    }
  });

  return {
    ok: true,
    data: {
      handle,
      network,
      generatedAt: now.toISOString(),
      wallets: profile.wallets,
      contracts,
    },
  };
}

async function loadActivity30d(
  address: string,
  now: Date,
): Promise<{ activity: EvidenceActivity; invocationRows?: InvocationRow[] }> {
  if (!process.env.DATABASE_URL) return { activity: NO_ACTIVITY };
  try {
    const { prisma } = await import('@signet/db');
    const contract = await prisma.contract.findUnique({
      where: { address },
      select: { id: true },
    });
    if (!contract) return { activity: NO_ACTIVITY };

    const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000);
    const [rows, snapshot] = await Promise.all([
      prisma.contractInvocation.findMany({
        where: { contractId: contract.id, createdAt: { gte: cutoff } },
        select: { sourceAccount: true, createdAt: true },
      }),
      prisma.contractSnapshot.findFirst({
        where: { contractId: contract.id },
        orderBy: { capturedAt: 'desc' },
        select: { countedSince: true, totalIsFloor: true },
      }),
    ]);

    const callers = new Set<string>();
    let latestMs = -1;
    for (const r of rows) {
      callers.add(r.sourceAccount);
      const ms = r.createdAt.getTime();
      if (ms > latestMs) latestMs = ms;
    }

    return {
      activity: {
        invocations30d: rows.length,
        distinctCallers30d: callers.size,
        lastActivity: latestMs >= 0 ? new Date(latestMs).toISOString() : null,
        countedSince: snapshot?.countedSince ? snapshot.countedSince.toISOString() : null,
        totalIsFloor: Boolean(snapshot?.totalIsFloor),
        source: 'db',
      },
      invocationRows: rows.map((r) => ({ sourceAccount: r.sourceAccount })),
    };
  } catch {
    return { activity: NO_ACTIVITY };
  }
}

export function createLiveEvidenceDeps(
  handle: string,
  network: Network = STELLAR_NETWORK as Network,
  options: { getAccountCreator?: (account: string) => Promise<string | null> } = {},
): EvidenceDeps {
  const now = () => new Date();

  return {
    network,
    now,
    getAccountCreator: options.getAccountCreator ?? defaultAccountCreator,
    async resolveHandle(h) {
      if (process.env.DATABASE_URL) {
        const { prisma } = await import('@signet/db');
        const profile = await prisma.profile.findUnique({
          where: { handle: h },
          include: { wallets: { select: { pubkey: true, source: true } } },
        });
        if (profile && profile.wallets.length > 0) {
          return {
            wallets: profile.wallets.map((w) => ({ address: w.pubkey, source: w.source })),
          };
        }
      }
      try {
        const resolved = await getV1ResolveHandle(h, { network });
        if (!resolved.wallet) return null;
        return { wallets: [{ address: resolved.wallet, source: 'onchain' }] };
      } catch (err) {
        if (err instanceof V1Error && err.code === 'not_found') return null;
        throw err;
      }
    },
    async loadContract(address) {
      const [verdict, provenance, activityResult] = await Promise.all([
        attributeContract(handle, address),
        contractProvenance(address, {
          async findContract(addr) {
            if (!process.env.DATABASE_URL) return null;
            try {
              const { prisma } = await import('@signet/db');
              const row = await prisma.contract.findUnique({
                where: { address: addr },
                select: {
                  deployerPubkey: true,
                  deployTxHash: true,
                  deployedAt: true,
                  wasmHash: true,
                  network: true,
                },
              });
              if (!row) return null;
              return {
                deployerPubkey: row.deployerPubkey,
                deployTxHash: row.deployTxHash,
                deployedAt: row.deployedAt,
                wasmHash: row.wasmHash,
                network: row.network,
              };
            } catch {
              return null;
            }
          },
          async lookupHandle(wallet) {
            if (!process.env.DATABASE_URL) return null;
            try {
              const { prisma } = await import('@signet/db');
              const row = await prisma.wallet.findUnique({
                where: { pubkey: wallet },
                select: { profile: { select: { handle: true } } },
              });
              return row?.profile?.handle ?? null;
            } catch {
              return null;
            }
          },
          async liveWasmHash(addr) {
            const { loadLiveInstance } = await import('../../server/contract-header-source.ts');
            const live = await loadLiveInstance(addr, network);
            return live.wasmHash;
          },
        }),
        loadActivity30d(address, now()),
      ]);

      const deployedByApplicant: 'yes' | 'no' | 'unknown' =
        verdict.status === 'attributed'
          ? 'yes'
          : verdict.status === 'not-attributed'
            ? 'no'
            : 'unknown';

      const attribution =
        verdict.status === 'attributed'
          ? {
              wallet: verdict.contract.wallet ?? verdict.contract.deployerPubkey,
              method: verdict.source === 'database' ? 'indexer' : 'deployer-check',
            }
          : null;

      const deployerAddress =
        provenance?.deployer?.wallet ??
        (verdict.status === 'attributed' ? verdict.contract.deployerPubkey : null);
      const deployer = deployerAddress
        ? { address: deployerAddress, factoryCreated: deployerAddress.startsWith('C') }
        : null;

      const wasmHash =
        provenance?.wasmHash ??
        (verdict.status === 'attributed' ? verdict.contract.wasmHash : null);
      let verification: {
        status: 'verified' | 'mismatched' | 'unverified';
        signedCount?: number;
      } | null = null;
      if (wasmHash) {
        try {
          const res = await getVerification(wasmHash);
          verification = {
            status: res.data.status,
            signedCount: res.data.attestations.filter((a) => a.signed).length,
          };
        } catch {
          verification = null;
        }
      }

      return {
        deployedByApplicant,
        attribution,
        deployer,
        verification,
        activity: activityResult.activity,
        ...(activityResult.invocationRows
          ? { invocationRows: activityResult.invocationRows }
          : {}),
      };
    },
  };
}

/** HTTP route handler for `GET /api/v1/evidence` (#1172), served `no-store`. */
export function evidenceHandler(depsFactory?: (handle: string) => EvidenceDeps) {
  return withV1(
    async (req: Request) => {
      const url = new URL(req.url, 'http://localhost');
      const handle = parseHandle(url.searchParams.get('handle') ?? '');
      const rawContracts = url.searchParams.get('contracts');
      const deps = depsFactory ? depsFactory(handle) : createLiveEvidenceDeps(handle);
      const res = await getEvidence(handle, rawContracts, deps);
      if (!res.ok) {
        return fail(res.code as V1ErrorCode, res.message, res.details, {
          status: res.status,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      return ok(res.data, undefined, { headers: { 'Cache-Control': 'no-store' } });
    },
    { cache: 'no-store' },
  );
}
