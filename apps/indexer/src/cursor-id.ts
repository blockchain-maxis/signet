/**
 * Two indexers can share one database only if their rows do not collide. Testnet keeps the original
 * ids, so an existing deployment does not restart from nothing.
 */
export function scopedId(network: string, id: string): string {
  return network === 'testnet' ? id : `${network}:${id}`;
}
