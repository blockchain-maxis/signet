/**
 * Fail-fast guard against a network / endpoint mismatch (verifier side).
 *
 * The verifier talks to two networks: it reads wasm from the source network
 * (`VERIFIER_SOURCE_NETWORK` / `VERIFIER_SOURCE_RPC_URL`) and submits `attest`
 * on the registry network (`VERIFIER_REGISTRY_NETWORK` / `VERIFIER_REGISTRY_RPC_URL`).
 * Each pair is checked here, so a network flipped to mainnet with its RPC left at
 * a testnet host fails at startup instead of reading or writing the wrong chain.
 *
 * Mainnet Soroban RPC has no public SDF host (paid/self-hosted on an arbitrary
 * domain), so only the unambiguous SDF public hosts are flagged; a custom
 * mainnet RPC URL is left alone rather than false-flagged.
 *
 * Copied from apps/indexer/src/network-guard.ts (which mirrors
 * apps/web/lib/network-guard.ts) — kept per-package so the independent runtimes
 * stay decoupled.
 */

export interface NetworkUrl {
  /** Env var name, for the error message (e.g. `VERIFIER_SOURCE_RPC_URL`). */
  label: string;
  /** The configured URL (may be empty/unset — skipped). */
  url: string;
}

import { normalizeNetwork } from '@signet/types';

/** True when `network` names Stellar mainnet (`mainnet` / `public` / `pubnet`). */
export function isMainnetNetwork(network: string): boolean {
  try {
    return normalizeNetwork(network) === 'mainnet';
  } catch {
    return false;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

/** A URL that unambiguously points at Stellar *testnet* (or futurenet) infra. */
function isTestnetHost(url: string): boolean {
  const h = hostOf(url);
  return h.includes('testnet') || h.includes('futurenet');
}

/**
 * A URL that unambiguously points at Stellar *mainnet* SDF infra. Paid/self-hosted
 * mainnet RPC lives on arbitrary hosts we cannot classify, so those are NOT
 * flagged — only the SDF public hosts and any host that literally says mainnet.
 */
function isMainnetHost(url: string): boolean {
  const h = hostOf(url);
  if (!h || h.includes('testnet') || h.includes('futurenet')) return false;
  return (
    h === 'horizon.stellar.org' ||
    h === 'soroban.stellar.org' ||
    h === 'rpc.stellar.org' ||
    h.includes('mainnet') ||
    h.includes('pubnet')
  );
}

/**
 * Returns a human-readable description of a network/URL mismatch, or `null` when
 * the configured network and every URL agree.
 */
export function checkNetworkUrls(
  network: string,
  urls: NetworkUrl[],
  /** The env var that set `network`, e.g. `VERIFIER_SOURCE_NETWORK`. */
  networkLabel: string,
): string | null {
  const mainnet = isMainnetNetwork(network);
  const offenders: string[] = [];
  for (const { label, url } of urls) {
    if (!url) continue;
    if (mainnet && isTestnetHost(url)) {
      offenders.push(`${label} (${url}) points at Stellar testnet`);
    } else if (!mainnet && isMainnetHost(url)) {
      offenders.push(`${label} (${url}) points at Stellar mainnet`);
    }
  }
  if (offenders.length === 0) return null;

  const target = mainnet ? 'mainnet' : 'testnet';
  return (
    `Network/endpoint mismatch: ${networkLabel} is "${network}" but ` +
    offenders.join('; ') +
    `. The verifier would use the wrong chain. Point the endpoint at a ` +
    `${target} host, or correct ${networkLabel}.`
  );
}

/** Throws when the configured network and its RPC URL disagree. */
export function assertNetworkUrls(network: string, urls: NetworkUrl[], networkLabel: string): void {
  const message = checkNetworkUrls(network, urls, networkLabel);
  if (message) throw new Error(message);
}
