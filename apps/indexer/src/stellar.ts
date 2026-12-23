import { Address, Horizon, hash, xdr, StrKey } from '@stellar/stellar-sdk';

export function createHorizonServer(horizonUrl: string): Horizon.Server {
  return new Horizon.Server(horizonUrl, { allowHttp: false });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type ExtractContractReason =
  | 'not-soroban'
  | 'no-return-value'
  | 'not-contract-address'
  | 'unsupported-meta-version'
  | 'decode-error';

export type ExtractContractResult =
  | { ok: true; address: string; metaVersion: number }
  | { ok: false; reason: ExtractContractReason; metaVersion?: number };

/**
 * Parse a transaction's result_meta_xdr to extract the deployed contract address.
 * Handles TransactionMeta v3 and v4 (protocol 23+).
 * Returns a discriminated result distinguishing successful extraction from decode
 * or unsupported meta errors.
 */
export function extractContractAddress(resultMetaXdr: string): ExtractContractResult {
  let meta: xdr.TransactionMeta;
  try {
    meta = xdr.TransactionMeta.fromXDR(resultMetaXdr, 'base64');
  } catch {
    return { ok: false, reason: 'decode-error' };
  }

  const switchVal = meta.switch();
  let returnVal: xdr.ScVal | null = null;
  let metaVersion: number;

  switch (switchVal) {
    case 3: {
      metaVersion = 3;
      const v3 = meta.v3();
      const sorobanMeta = v3.sorobanMeta();
      if (!sorobanMeta) {
        return { ok: false, reason: 'not-soroban', metaVersion };
      }
      returnVal = sorobanMeta.returnValue();
      break;
    }
    case 4: {
      metaVersion = 4;
      const v4 = meta.v4();
      const sorobanMeta = v4.sorobanMeta();
      if (!sorobanMeta) {
        return { ok: false, reason: 'not-soroban', metaVersion };
      }
      returnVal = sorobanMeta.returnValue();
      break;
    }
    default:
      return {
        ok: false,
        reason: 'unsupported-meta-version',
        metaVersion: typeof switchVal === 'number' ? switchVal : undefined,
      };
  }

  if (!returnVal) {
    return { ok: false, reason: 'no-return-value', metaVersion };
  }

  try {
    if (returnVal.switch().name !== 'scvAddress') {
      return { ok: false, reason: 'not-contract-address', metaVersion };
    }

    const addr = returnVal.address();
    if (addr.switch().name !== 'scAddressTypeContract') {
      return { ok: false, reason: 'not-contract-address', metaVersion };
    }

    const contractId = addr.contractId();
    const address = StrKey.encodeContract(Buffer.from(contractId as unknown as Uint8Array));
    return { ok: true, address, metaVersion };
  } catch {
    return { ok: false, reason: 'decode-error', metaVersion };
  }
}

/**
 * The address of a contract created from a deployer address and a salt: the
 * hash of its contract-id preimage. Needs nothing but the operation record, so
 * it works when Horizon sends no `result_meta_xdr` (#1099). Horizon prints the
 * 32-byte salt as a decimal integer, and leaves both fields empty for a
 * contract created from an asset; `null` for that and for anything malformed.
 *
 * Says where the contract *would* be: the caller must already know the
 * transaction succeeded.
 */
export function deriveContractAddress(
  deployer: unknown,
  salt: unknown,
  networkPassphrase: string,
): string | null {
  if (typeof deployer !== 'string' || !deployer) return null;
  if (typeof salt !== 'string' || !/^\d+$/.test(salt)) return null;
  const hex = BigInt(salt).toString(16);
  if (hex.length > 64) return null;

  try {
    const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(Buffer.from(networkPassphrase)),
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({
            address: Address.fromString(deployer).toScAddress(),
            salt: Buffer.from(hex.padStart(64, '0'), 'hex'),
          }),
        ),
      }),
    );
    return StrKey.encodeContract(hash(preimage.toXDR()));
  } catch {
    return null;
  }
}
