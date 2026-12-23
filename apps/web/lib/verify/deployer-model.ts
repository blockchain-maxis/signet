/**
 * Wording for the deployer card on `/verify/{address}` (#1166): who deployed the
 * contract, how Signet knows, and what else that wallet deployed.
 *
 * An unbound deployer is a normal case, so it is stated and never judged. A
 * contract whose deployer is unknown, or that another contract created, names
 * no wallet at all.
 */

import { describeWalletSource } from '@signet/types';
import { truncateMiddle } from '../contract-header.ts';
import { formatDate } from '../format-date.ts';

export const MAX_OTHER_CONTRACTS = 5;

/** The fields of the #1162 provenance payload this card reads. */
export interface DeployerProvenance {
  deployer: {
    address: string;
    /** `null` when nobody has checked whether a factory created the contract. */
    factoryCreated: boolean | null;
  } | null;
  builder: { handle: string; walletSource: string } | null;
  otherContracts: {
    items: readonly { address: string; deployedAt: string | null }[];
    /** True when the list is incomplete, including when it could not be read. */
    truncated: boolean;
  };
  activity: {
    txCount24h: number;
    txCountTotal: number;
    countedSince: string | null;
    totalIsFloor: boolean;
  } | null;
}

export interface OtherContractRow {
  address: string;
  display: string;
  href: string;
  deployed: string | null;
}

export interface DeployerCardModel {
  kind: 'bound' | 'unbound' | 'factory' | 'unknown';
  /** The sentence around the handle, or the whole sentence when there is none. */
  headline: string;
  handle: { label: string; href: string } | null;
  wallet: { address: string; display: string } | null;
  /** How the wallet is linked to the handle. */
  link: { marker: string; label: string; description: string } | null;
  /** `null` when there is no deployer wallet to list contracts for. */
  others: {
    rows: OtherContractRow[];
    /** Why the list is empty or may be incomplete. */
    note: string | null;
    more: { label: string; href: string | null } | null;
  } | null;
  activity: string[];
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString('en-GB')} ${noun}${n === 1 ? '' : 's'}`;
}

function activityLines(activity: DeployerProvenance['activity']): string[] {
  if (!activity) return ["This contract isn't indexed, so Signet has no activity counts for it."];
  const total = count(activity.txCountTotal, 'transaction');
  const since = activity.countedSince ? ` since ${formatDate(activity.countedSince)}` : ' in total';
  return [
    `${count(activity.txCount24h, 'transaction')} in the last 24 hours`,
    `${activity.totalIsFloor ? 'at least ' : ''}${total}${since}`,
  ];
}

function otherContracts(
  { items, truncated }: DeployerProvenance['otherContracts'],
  profileHref: string | null,
): NonNullable<DeployerCardModel['others']> {
  const rows = items.slice(0, MAX_OTHER_CONTRACTS).map((item) => ({
    address: item.address,
    display: truncateMiddle(item.address, 8, 6),
    href: `/verify/${item.address}`,
    deployed: item.deployedAt ? formatDate(item.deployedAt) : null,
  }));
  const hidden = items.length - rows.length;
  let note: string | null = null;
  if (rows.length === 0) {
    note = truncated
      ? "Signet can't list this wallet's other contracts right now."
      : 'Signet has indexed no other contracts from this wallet.';
  } else if (hidden === 0 && truncated) {
    note = 'This list may be incomplete.';
  }
  return {
    rows,
    note,
    more:
      hidden > 0
        ? { label: `and ${truncated ? 'at least ' : ''}${hidden} more`, href: profileHref }
        : null,
  };
}

export function buildDeployerModel(provenance: DeployerProvenance): DeployerCardModel {
  const { deployer, builder } = provenance;
  const activity = activityLines(provenance.activity);
  const nobody = { handle: null, wallet: null, link: null, others: null, activity };

  if (deployer?.factoryCreated) {
    return {
      ...nobody,
      kind: 'factory',
      headline: "Deployed by another contract. Signet doesn't attribute factory-created contracts.",
    };
  }
  // Until a factory is ruled out, the address could belong to whoever called
  // the factory, so naming it as the deployer would be a guess.
  if (!deployer || deployer.factoryCreated === null) {
    return {
      ...nobody,
      kind: 'unknown',
      headline: "Signet doesn't know who deployed this contract.",
    };
  }

  const wallet = { address: deployer.address, display: truncateMiddle(deployer.address, 6, 6) };
  if (!builder) {
    return {
      kind: 'unbound',
      headline: `Deployed by ${wallet.display}. This wallet isn't linked to a Signet handle.`,
      handle: null,
      wallet,
      link: null,
      others: otherContracts(provenance.otherContracts, null),
      activity,
    };
  }

  const href = `/p/${encodeURIComponent(builder.handle)}`;
  const { marker, label, description } = describeWalletSource(builder.walletSource);
  return {
    kind: 'bound',
    headline: 'Deployed by',
    handle: { label: `@${builder.handle}`, href },
    wallet,
    link: { marker, label, description },
    others: otherContracts(provenance.otherContracts, href),
    activity,
  };
}
