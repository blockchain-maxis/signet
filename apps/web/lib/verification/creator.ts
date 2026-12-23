/**
 * Who created a contract Signet has not indexed? (#1178)
 *
 * Neither Soroban RPC nor Horizon can go from a contract ID to the transaction
 * that created it, so this takes two steps:
 *
 * 1. **StellarExpert** gives the creating account and the time, in seconds, but
 *    no transaction. For a contract made by a factory, the account is the one
 *    that sent the transaction, not the factory.
 * 2. **Horizon** finds the ledger that closed at that time, then the account's
 *    transaction in it whose footprint writes this contract's instance. Its host
 *    function says whether the account or a factory created the contract.
 *
 * When step 2 finds nothing, the explorer's answer is returned without a
 * transaction, and `factoryCreated` stays null: not known is not the same as no.
 *
 * Off unless `CONTRACT_CREATOR_LOOKUP=stellar-expert`. On mainnet StellarExpert
 * currently answers this request with `402 Payment Required`, which reads as "not
 * known" here.
 */
import { TransactionBuilder, Address, FeeBumpTransaction, xdr } from '@stellar/stellar-sdk';
import { networkPassphrase, type Network } from '@signet/types';
import { STELLAR_NETWORK } from '../chain.ts';
import { isContractAddress } from '../contract-address.ts';
import { logger } from '../logger.ts';
import { explorerFor } from '../contract-header.ts';
import { contractTag, nextDataCache, type DataCache } from '../server/contract-cache.ts';

export interface ContractCreator {
  /** The account that created the contract, or sent the transaction that did. */
  creator: string;
  /** ISO-8601. */
  createdAt: string;
  createTxHash: string | null;
  /** The factory's address when a contract created this one. */
  viaContract: string | null;
  /** Null when the creating transaction was not found. */
  factoryCreated: boolean | null;
  source: 'explorer';
}

export interface CreatorDeps {
  enabled?: boolean;
  /** GET a URL as JSON. Throws on a transport failure or a non-2xx answer. */
  getJson?: (url: string) => Promise<unknown>;
  /** Null when no Horizon endpoint is configured for the network. */
  horizonUrl?: string | null;
  cache?: DataCache;
}

export const CREATOR_TTL_SECONDS = 24 * 60 * 60;
const TIMEOUT_MS = 4_000;
const EXPLORER_API = 'https://api.stellar.expert/explorer';
const SECONDS_PER_LEDGER = 5;
/** Each step lands closer to the right ledger; testnet samples needed two or three. */
const MAX_LEDGER_STEPS = 8;

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

interface LedgerRecord {
  sequence: number;
  closed_at: string;
}

interface OperationRecord {
  transaction_hash: string;
  created_at: string;
  transaction?: { envelope_xdr?: string };
}

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

type GetJson = NonNullable<CreatorDeps['getJson']>;

/** The ledger that closed at `time`, found by stepping back from the newest one. */
async function ledgerAt(horizon: string, time: number, getJson: GetJson): Promise<number | null> {
  const newest = (await getJson(`${horizon}/ledgers?order=desc&limit=1`)) as {
    _embedded: { records: LedgerRecord[] };
  };
  let ledger = newest._embedded.records[0];
  for (let step = 0; ledger && step < MAX_LEDGER_STEPS; step++) {
    const off = seconds(ledger.closed_at) - time;
    if (off === 0) return ledger.sequence;
    const back = Math.round(off / SECONDS_PER_LEDGER) || Math.sign(off);
    ledger = (await getJson(`${horizon}/ledgers/${ledger.sequence - back}`)) as LedgerRecord;
  }
  return null;
}

/**
 * How a transaction created `address`, or null when it did not write that
 * contract's instance.
 */
function creationIn(
  envelope: string,
  address: string,
  network: Network,
): { viaContract: string | null } | null {
  const parsed = TransactionBuilder.fromXDR(envelope, networkPassphrase(network));
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;

  const instance = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(address).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  ).toXDR('base64');
  const inner = tx.toEnvelope().v1().tx();
  if (inner.ext().switch() !== 1) return null;
  const written = inner.ext().sorobanData().resources().footprint().readWrite();
  if (!written.some((key) => key.toXDR('base64') === instance)) return null;

  const [operation] = tx.operations;
  if (operation?.type !== 'invokeHostFunction') return null;
  switch (operation.func.switch().name) {
    case 'hostFunctionTypeCreateContract':
    case 'hostFunctionTypeCreateContractV2':
      return { viaContract: null };
    case 'hostFunctionTypeInvokeContract': {
      const called = operation.func.invokeContract().contractAddress();
      return { viaContract: Address.fromScAddress(called).toString() };
    }
    default:
      return null;
  }
}

async function findTransaction(
  address: string,
  network: Network,
  creator: string,
  created: number,
  horizon: string,
  getJson: GetJson,
): Promise<{ hash: string; viaContract: string | null } | null> {
  const ledger = await ledgerAt(horizon, created, getJson);
  if (ledger === null) return null;
  // Horizon's paging tokens start with the ledger number, so this begins there.
  const cursor = (BigInt(ledger) << 32n).toString();
  const page = (await getJson(
    `${horizon}/accounts/${creator}/operations?order=asc&limit=50&cursor=${cursor}&join=transactions`,
  )) as { _embedded: { records: OperationRecord[] } };

  for (const operation of page._embedded.records) {
    if (seconds(operation.created_at) !== created) break;
    const envelope = operation.transaction?.envelope_xdr;
    const creation = envelope ? creationIn(envelope, address, network) : null;
    if (creation) return { hash: operation.transaction_hash, ...creation };
  }
  return null;
}

async function defaultHorizonUrl(network: Network): Promise<string | null> {
  // The configured Horizon serves one network, and must not be asked about another.
  if (network !== STELLAR_NETWORK) return null;
  const { HORIZON_URL } = await import('../server/horizon.ts');
  return HORIZON_URL.replace(/\/$/, '');
}

/** Null when the lookup is off, or the explorer does not know the contract. */
export async function findCreator(
  address: string,
  network: Network,
  deps: CreatorDeps = {},
): Promise<ContractCreator | null> {
  const enabled = deps.enabled ?? process.env.CONTRACT_CREATOR_LOOKUP === 'stellar-expert';
  if (!enabled || !isContractAddress(address)) return null;
  const getJson = deps.getJson ?? fetchJson;

  return (deps.cache ?? nextDataCache).remember<ContractCreator | null>({
    key: ['contract-creator', network, address],
    tags: [contractTag(address)],
    ttlSeconds: CREATOR_TTL_SECONDS,
    compute: async () => {
      let creator: string;
      let created: number;
      try {
        const answer = (await getJson(
          `${EXPLORER_API}/${explorerFor(network)}/contract/${address}`,
        )) as { creator?: unknown; created?: unknown };
        if (typeof answer.creator !== 'string' || !Number.isInteger(answer.created)) {
          return { value: null, cache: false };
        }
        creator = answer.creator;
        created = answer.created as number;
      } catch (error) {
        logger.warn({ err: error, address, network }, 'contractCreator.explorerFailed');
        return { value: null, cache: false };
      }

      let found: Awaited<ReturnType<typeof findTransaction>> = null;
      try {
        const horizon =
          deps.horizonUrl === undefined ? await defaultHorizonUrl(network) : deps.horizonUrl;
        if (horizon) {
          found = await findTransaction(address, network, creator, created, horizon, getJson);
        }
      } catch (error) {
        logger.warn({ err: error, address, network }, 'contractCreator.transactionFailed');
      }

      return {
        value: {
          creator,
          createdAt: new Date(created * 1000).toISOString(),
          createTxHash: found?.hash ?? null,
          viaContract: found?.viaContract ?? null,
          factoryCreated: found ? found.viaContract !== null : null,
          source: 'explorer',
        },
        // Without its transaction the answer may be incomplete only for now.
        cache: found !== null,
      };
    },
  });
}
