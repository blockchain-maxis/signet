import { Address, StrKey, type xdr } from '@stellar/stellar-sdk';
import { Client } from '@signet/attestation-registry-client';
import { CONTRACT_A, WASM_HASH_2 } from './contracts';

/**
 * A verdict with two signatures, for the `/verify/{address}` e2e (#1174, #1199).
 *
 * TEST-ONLY DATA, like `contracts.ts`. The mock RPC (`docs-failures.ts`) hands
 * a call to this registry over to `attestationRegistryAnswer`, and the signing
 * transactions come from the rows `seedVerdictFixture` writes, as they do from
 * the indexer.
 *
 *   VERDICT_CONTRACT runs VERDICT_WASM
 *     ├─ e2e-rebuilder   rebuilt it: matches, transaction indexed
 *     └─ e2e-attestor    could not reproduce it, transaction not indexed
 */

/** The attestation registry the e2e server is configured with. */
export const MOCK_ATTESTATION_REGISTRY_ID = StrKey.encodeContract(Buffer.alloc(32, 0x7a));
export const VERDICT_CONTRACT = CONTRACT_A;
export const VERDICT_WASM = WASM_HASH_2;

const account = (byte: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, byte));
const REBUILDER = { handle: 'e2e-rebuilder', address: account(0x91) };
const ATTESTOR = { handle: 'e2e-attestor', address: account(0x92) };
const SIGNING_TX = '9a'.repeat(32);

const RECORDS = [
  {
    verifier: REBUILDER.address,
    handle: REBUILDER.handle,
    ledger: 1_000_000,
    attestation: {
      wasm_hash: Buffer.from(VERDICT_WASM, 'hex'),
      method: { tag: 'Sep58Rebuild' },
      result: { tag: 'Verified' },
      reason: 0,
      source_uri: `https://codeload.github.com/signet-labs/example-contract/tar.gz/${'c0'.repeat(20)}`,
      source_sha256: Buffer.alloc(32, 0x5a),
      build_image: `docker.io/stellar/stellar-cli@sha256:${'d1'.repeat(32)}`,
      bundle_hash: undefined,
    },
  },
  {
    verifier: ATTESTOR.address,
    handle: ATTESTOR.handle,
    ledger: 1_000_050,
    attestation: {
      wasm_hash: Buffer.from(VERDICT_WASM, 'hex'),
      method: { tag: 'Sep55Attestation' },
      result: { tag: 'Unreproducible' },
      reason: 201,
      source_uri: 'github:signet-labs/example-contract',
      source_sha256: undefined,
      build_image: '',
      bundle_hash: undefined,
    },
  },
];

const { spec } = new Client({
  contractId: MOCK_ATTESTATION_REGISTRY_ID,
  networkPassphrase: 'e2e',
  rpcUrl: 'http://127.0.0.1',
  allowHttp: true,
});

/** What the registry returns for `name(args)`, or null for a function this fixture leaves out. */
export function attestationRegistryAnswer(name: string, args: xdr.ScVal[]): xdr.ScVal | null {
  const answer = (value: unknown) => spec.nativeToScVal(value, spec.getFunc(name).outputs()[0]!);
  if (name === 'verifier_count') return answer(2);
  if (name === 'get') {
    return answer(args[0]?.bytes().toString('hex') === VERDICT_WASM ? RECORDS : []);
  }
  return null;
}

/** The wallet a verifier's handle is bound to, for the mock identity registry's `resolve`. */
export function verifierWallet(handle: string): xdr.ScVal | null {
  const verifier = [REBUILDER, ATTESTOR].find((v) => v.handle === handle);
  return verifier ? new Address(verifier.address).toScVal() : null;
}

/** Stores the first signature's transaction, as the indexer does. Idempotent. */
export async function seedVerdictFixture(): Promise<void> {
  const { prisma } = await import('@signet/db');
  try {
    const id = `${SIGNING_TX}:0`;
    const { attestation, ledger } = RECORDS[0]!;
    const row = {
      registryContractId: MOCK_ATTESTATION_REGISTRY_ID,
      wasmHash: VERDICT_WASM,
      verifier: REBUILDER.address,
      handle: REBUILDER.handle,
      method: 'sep58_rebuild',
      result: 'verified',
      reason: 0,
      sourceUri: attestation.source_uri,
      buildImage: attestation.build_image,
      ledger,
      txHash: SIGNING_TX,
      createdAt: new Date('2026-12-01T12:00:00Z'),
    };
    await prisma.verificationAttestation.upsert({
      where: { id },
      update: row,
      create: { id, ...row },
    });
  } finally {
    await prisma.$disconnect();
  }
}
