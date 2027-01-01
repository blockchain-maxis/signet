# Judge Quickstart

This guide lets you check Signet from scratch in about ten minutes. You need a browser and `curl`. The command-line steps also use Node 18+ and the `stellar` CLI.

## 1. Check a contract in the browser

Open `/verify` on Signet (`https://signet-web-pearl.vercel.app/verify`), paste a Stellar contract ID (`C…`), a 64-character WASM hash, or a Stellar Expert link, and read the verdict page. Three to try:

| Contract                                                                                            | What you should see                                                   |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Blend v2 lending pool, mainnet: `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD`          | Built by a GitHub workflow in Blend's repository, with the commit     |
| Reflector price oracle, mainnet: `CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN`         | Built by a GitHub workflow in Reflector's repository, with the commit |
| Signet's own identity registry, testnet: `CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN` | No build information, so there was no source to check                 |

- What it shows today: whether GitHub signed the build of the live code, from which repository and commit, or that the code carries no build information, or that nobody has checked it.
- What it does not do yet: rebuild the code itself. A GitHub build signature is weaker than an independent rebuild, and the page says so.
- What it does not mean: matching source shows where the code came from, not that the code is safe or audited.

## 2. Read the same verdict as JSON

This is the code hash of Blend's v2 lending pool on mainnet:

```bash
SIGNET_URL="${SIGNET_URL:-https://signet-web-pearl.vercel.app}"
curl -sS "${SIGNET_URL}/api/v1/verify/a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e"
```

The response includes the overall `status`, every signed attestation, `queriedVerifiers`, `failedVerifiers`, and machine-readable `unverifiedReasons`. Unsigned reports never set `status`.

## 3. Check a signature yourself

Every signed verdict corresponds to an on-chain attestation transaction you can inspect independently:

1. Open the attestation transaction link from the verdict page on a Stellar block explorer.
2. Query the attestation registry directly from the command line:

```bash
stellar contract invoke \
  --id CBF7RWSX5XVITJBT4LBUH6JD5DNLLOPI77CEXMMDNTYNGHMBM22IXH4U \
  --network testnet \
  --source-account <your-key> \
  --send=no \
  -- \
  get \
  --wasm_hash a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e
```

The answer names the verifier, its handle, the source commit and the ledger it was signed in.

## 4. Confirm the signature landed

Ask Stellar's own testnet server, not Signet:

```bash
curl -sS https://horizon-testnet.stellar.org/transactions/06cf6a892cd95665cb19c931e75772e772c3414c542a2a68e3a4fdc30d1ef28f | grep '"successful"'
```

Steps 1 to 4 can also be run with `bash scripts/judge-quickstart.sh`.

## 5. Optional: the upgrade check

The `signet` CLI compares a new build with the live contract before you ship it. It is not on npm, so build it from source as [CLI.md](CLI.md) describes, then follow [SANDBOX.md](SANDBOX.md).

## On-chain references

| Reference                        | Network | Value                                                              |
| -------------------------------- | ------- | ------------------------------------------------------------------ |
| Identity registry contract       | testnet | `CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN`         |
| Attestation registry contract    | testnet | `CBF7RWSX5XVITJBT4LBUH6JD5DNLLOPI77CEXMMDNTYNGHMBM22IXH4U`         |
| Signed result for the Blend pool | testnet | `06cf6a892cd95665cb19c931e75772e772c3414c542a2a68e3a4fdc30d1ef28f` |
| Signed result for Reflector      | testnet | `b4f7c976a6984a891a176229018758155e1ef495a03697d5fe532e91711f81d7` |
| Blend v2 lending pool            | mainnet | `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD`         |
| Reflector price oracle           | mainnet | `CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN`         |

## Limits

- There is one verifier, `signet-verifier`, and the Signet team runs it. It is not an independent check.
- Results are signed on testnet, for code that runs on mainnet. The code hash is the same on both.
- Only GitHub build attestations (SEP-55) are checked. Rebuilding from source (SEP-58) is written but not connected.

## Built during Full Orbit

Signet existed before the hackathon: the identity registry, developer profiles, the indexer and the contract sandbox are earlier work. `full-orbit-baseline` marks the last commit before it opened. To list what was added since:

```bash
git log --oneline full-orbit-baseline..HEAD
```

## Run your own verifier

See [VERIFIER.md](VERIFIER.md).
