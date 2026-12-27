# Changelog

All notable changes to Signet will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

For release instructions and versioning procedures, see [`docs/RELEASING.md`](docs/RELEASING.md).

---

## Deployed Contract Registry

| Network             | Contract            | Contract ID                                                | WASM Hash                                                         | Deployed Date | Verification         |
| ------------------- | ------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------- | ------------- | -------------------- |
| **Stellar Testnet** | `identity-registry` | `CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN` | `936996c74b7d383c56ec174857b15927cdd29478c6909da332b4dec8b67335fe` | 2026-07-09    | Active (Soroban RPC) |
| **Stellar Mainnet** | `identity-registry` | _Pending deployment_                                       | _Pending deployment_                                              | _TBD_         | —                    |

---

## [Unreleased]

### Fixed

- The indexer's invocations worker skipped ledgers without a trace when it fell more than `INDEXER_EVENT_WINDOW_LEDGERS` behind; it now records each skipped range in `ContractInvocationGap` and logs `invocations.gap` ([#1234](https://github.com/blockchain-maxis/signet/issues/1234)). Requires the new migration.
- Handle discovery on `/handles` and the indexer's event workers failed on protocol 30 networks, because `@stellar/stellar-sdk` 16.1.0 cannot decode a protocol 30 ledger header (`getLatestLedger`). Requires 16.4.1 or later.

### Added

- The contract sandbox runs protocol 30: a third simulator lane on `soroban-env-host` and `soroban-simulation` 30.0.1 (#1190), so `signet sandbox`, `signet dev` and the fidelity checks work against today's testnet and mainnet again. The simulator's size budget is raised to match.
- A post-release smoke test of the published CLI (`.github/workflows/cli-install-smoke.yml`, #1229): `npx @signet/cli` and a global install from the public registry on each platform, and the GitHub Release archives against `checksums.txt`.
- `packages/mcp` (`@signet/mcp`): an MCP server whose `check_contract` tool tells an AI agent who deployed a contract and whether verifiers matched its code to source ([#1182](https://github.com/blockchain-maxis/signet/issues/1182)). Contract IDs need the provenance endpoint (#1162); wasm hashes work today.
- A scheduled registry keep-alive (`.github/workflows/keepalive.yml`, #1224). `scripts/keepalive-contract.mjs` gains `--handles-from <origin>` (every handle `GET /api/v1/profiles` lists) and `--min-days <n>` (exit 2 while a live entry has fewer days left; extensions then reach n + 30 days), sends extensions in batches, and no longer reports `liveCount is not defined` when a submission fails.
- Area-based code review assignments via `.github/CODEOWNERS` ([#231](https://github.com/blockchain-maxis/signet/issues/231)).
- CI concurrency group to cancel superseded in-progress workflow runs on push ([#229](https://github.com/blockchain-maxis/signet/issues/229)).
- Release procedure documentation and versioning policy in `docs/RELEASING.md` ([#227](https://github.com/blockchain-maxis/signet/issues/227)).
- Identity Registry migration runbook in `docs/CONTRACT_MIGRATION.md` ([#308](https://github.com/blockchain-maxis/signet/pull/308)).
- Multi-device and per-address session revocation with Upstash Redis backend support ([#307](https://github.com/blockchain-maxis/signet/pull/307)).
- Contract error drift checker `scripts/check-contract-errors.mjs` guarding Rust contract error codes against UI translation sync ([#238](https://github.com/blockchain-maxis/signet/pull/238)).
- Live testnet E2E seam test for claim → resolve → profile flow ([#240](https://github.com/blockchain-maxis/signet/pull/240)).

### Changed

- The sandbox UI's A/B diff view says in one sentence what the replayed calls mean, filters them by class (the arrow keys move only through the calls shown, and the filter is kept across reloads) and folds away more than ten unchanged calls (#1212).
- Public SDK type surface stabilized ahead of `@signet/sdk@0.1.0` release ([#310](https://github.com/blockchain-maxis/signet/pull/310)).
- Health route `/api/health` now reports nonce and rate-limit store status dynamically ([#309](https://github.com/blockchain-maxis/signet/pull/309)).
- Connect wallet badge dynamically renders the active configured network from `NEXT_PUBLIC_STELLAR_NETWORK` ([#168](https://github.com/blockchain-maxis/signet/issues/168)).

### Fixed

- Added static `/handles` route to sitemap indexing ([#222](https://github.com/blockchain-maxis/signet/issues/222)).
- Smoke tests now rely on semantic heading selectors instead of brittle copy assertions ([#219](https://github.com/blockchain-maxis/signet/issues/219)).
- Extended contract instance TTL on read paths to prevent storage archival of active registries ([#242](https://github.com/blockchain-maxis/signet/pull/242)).

### Removed

- Retired the unused message-signing auth endpoints `POST /api/auth/challenge` and `POST /api/auth/verify` along with their server helpers (`createChallenge`, `verifyChallenge`, `redeemChallenge`, `verifySignature`) and `signMessage` in `@signet/web`; sign-in now goes exclusively through SEP-10 (`GET`/`POST /api/auth/sep10`) ([#894](https://github.com/blockchain-maxis/signet/issues/894)).
- The synthetic demo profiles (`aquawolf`, `sorobuilder`, `stellardev`) and everything that served them: the shared persona list in `@signet/types`, the static operation fixtures under `apps/web/public/data/`, the indexer's demo seed and its `--reseed` flag / `indexer:seed` script, the landing page's "See it in action" and fabricated featured-developer sections, and the demo-wallet check workflow. Profiles now resolve database → chain only, activity database → Horizon only, and `/handles` lists only handles confirmed on the Identity Registry — with no registry configured it says so and lists nothing.

---

## [0.1.0] — not yet tagged

<!--
Everything below shipped to `main` and is what a first release would contain.
It is deliberately not dated: `docs/RELEASING.md` makes an annotated git tag
the marker of a release, no such tag exists yet, and `packages/sdk` is still
at 0.0.0. Date this heading when v0.1.0 is actually tagged and published.
-->

### Added

- Initial release of Signet developer career record platform.
- **Identity Registry Contract** (`packages/contracts/identity-registry`):
  - On-chain handle claim, transfer, and release methods with owner authorization (`require_auth`).
  - Read-path TTL extension for bound records and contract instance.
  - Comprehensive unit test suite and property-based invariant testing.
- **Web Application** (`apps/web`):
  - Landing page, how-it-works guide, and public `/p/{handle}` profiles.
  - Discovery directory at `/handles` reading direct Soroban events.
  - Stellar Wallets Kit wallet connection and SEP-10 Sign-In With Stellar (SIWS) authentication.
  - tRPC API endpoints for profile queries, handle resolution, and health reporting.
- **Indexer Worker** (`apps/indexer`):
  - Horizon polling worker for deployment and operation indexing into PostgreSQL.
  - Attestation event parser for on-chain identity binding events.
- **TypeScript SDK** (`@signet/sdk`):
  - Read-only client for querying profiles, resolved handles, and platform health.
