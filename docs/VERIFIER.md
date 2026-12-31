# Running a verifier

A verifier checks where a contract's code came from and signs the result on the attestation registry. Anyone with a Signet handle can run one. More verifiers run by different people make each result worth more: today there is only one, and the Signet team runs it.

## What it does

1. Reads the contract's code hash from the network it lives on.
2. Reads the source repository named inside the code.
3. Asks GitHub for the build attestation of that hash and checks its signature offline, against a trust root committed to this repository.
4. Signs the result on the attestation registry, on testnet.

Code with no build information is signed as "no build information". If a check cannot finish, nothing is signed.

Rebuilding from source (SEP-58) is written but not connected, so the verifier never reports a rebuild.

## Set up

You need Node 22+, `pnpm install`, and a key of your own that holds a Signet handle. Fund a new testnet key, then claim a handle for it:

```bash
stellar keys generate my-verifier --network testnet --fund
stellar contract invoke --network testnet --source-account my-verifier \
  --id CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN \
  -- claim --wallet "$(stellar keys address my-verifier)" --handle my-verifier
```

Then set the environment. Reading the key from the CLI keeps it out of your files and shell history:

```bash
export VERIFIER_SECRET_KEY="$(stellar keys show my-verifier)"
export VERIFIER_HANDLE=my-verifier
export ATTESTATION_REGISTRY_ID=CBF7RWSX5XVITJBT4LBUH6JD5DNLLOPI77CEXMMDNTYNGHMBM22IXH4U
export VERIFIER_SOURCE_NETWORK=mainnet
export VERIFIER_SOURCE_RPC_URL=https://mainnet.sorobanrpc.com
export VERIFIER_GITHUB_TOKEN="$(gh auth token)"   # optional, raises GitHub's rate limit
```

## Run

```bash
pnpm --filter @signet/verifier start register       # once
VERIFIER_DRY_RUN=true pnpm --filter @signet/verifier start verify <C…>   # check, sign nothing
pnpm --filter @signet/verifier start verify <C…>    # check and sign
pnpm --filter @signet/verifier start seed seeds/mainnet-demo.json
```

`start` with no command works through queued jobs, which needs `DATABASE_URL`.

A result the registry already holds from your key is not signed again. If the network is slow and calls fail with `Account not found` or `fetch failed`, set `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=5000`: Node gives each address only 250 ms to connect by default.

## Keep the key safe

- Use a key that does nothing else. It only needs enough XLM for fees.
- Never pass the key to a build container or write it to a file in the repository.
- Restrict build images to pinned digests on the allowlist. A source build runs somebody else's code.

Every setting is in [`apps/verifier/README.md`](../apps/verifier/README.md).
