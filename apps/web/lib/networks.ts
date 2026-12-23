import { assertNetworkUrls } from './network-guard.ts';

/**
 * The networks this deployment can read contracts from: its own, plus another only when its RPC URL
 * variable is set. Wasm hashes are network-independent; turning a `C…` address into one is not.
 */
export type ReadNetwork = 'testnet' | 'mainnet';

export function readNetworks(
  own: ReadNetwork,
  ownRpcUrl: string,
  env: Record<string, string | undefined> = process.env,
): Map<ReadNetwork, string> {
  const networks = new Map<ReadNetwork, string>([[own, ownRpcUrl]]);
  for (const network of ['testnet', 'mainnet'] as const) {
    const label = `SOROBAN_RPC_URL_${network.toUpperCase()}`;
    const url = env[label];
    if (!url || network === own) continue;
    assertNetworkUrls(network, [{ label, url }]);
    networks.set(network, url);
  }
  return networks;
}
