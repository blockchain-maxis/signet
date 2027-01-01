# Indexer operator runbook

`apps/indexer` is a single long-running Node process that keeps the Signet database in
sync with Stellar. It has no HTTP surface and no scheduler: it loops forever, and each
pass through the loop (a **tick**) runs every worker in a fixed order, then sleeps
`INDEXER_TICK_INTERVAL_MS` (default 30 s) — checking every 2s during that sleep for a
pending index request (see below) and starting the next tick early if one exists, rather
than always waiting out the full interval.

**Linking a wallet triggers indexing promptly, not just on the next scheduled tick.**
`apps/web/lib/server/account.ts`'s `linkDeployWallet` sets `Wallet.indexRequestedAt` on
every (re-)link — no new IPC, the database the indexer already polls is the signal
channel. The deployment worker clears it once the wallet has actually been scanned
(success or failure — a failed scan still _attempted_ one promptly, and leaving it set
after a transient Horizon error would keep forcing short ticks for as long as Horizon
stays down). A plain timestamp column, not a queue, so relinking just overwrites it —
the trigger itself is idempotent under repeated links. The dashboard shows an
"indexing…" state for a wallet with `indexRequestedAt` still set
(`LinkedWallet.indexingPending`), instead of rendering a just-linked wallet as if it
were confirmed to have no activity.

This document is for whoever has to answer "is it healthy", "where did it stop" and "how
do I restart it safely". For the data model see [`packages/db/prisma/schema.prisma`](../packages/db/prisma/schema.prisma);
for how the indexer fits the rest of the system see [`ARCHITECTURE.md`](../ARCHITECTURE.md).

---

## 1. Workers

Entry point: [`apps/indexer/src/index.ts`](../apps/indexer/src/index.ts); the tick itself is
`runTick` in [`apps/indexer/src/tick.ts`](../apps/indexer/src/tick.ts). Workers run
sequentially inside one tick, in this order. A failure stays inside the worker it happened
in: deployment, activity and operations catch per wallet or per contract, and anything
that escapes a worker is caught around that worker, logged as `worker.failed`, and counted
as zero in that tick. The workers after it still run, and `failedWorkers` on the
`tick.summary` line names the ones that threw.

| #   | Worker                 | Runs                                                                           | Input                                                                                                                                                                                                                                                                                                                                                                                        | Writes                                                                                                                                                                                                                                                                                                                 |
| --- | ---------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **attestation**        | Every tick, **skipped entirely** when no registry contract id is configured    | Soroban RPC `getEvents` on the Identity Registry                                                                                                                                                                                                                                                                                                                                             | `Profile`, `Wallet` (`source: 'onchain'`), cursor `attestation`                                                                                                                                                                                                                                                        |
| 2   | **verification**       | Every tick, **skipped entirely** when no attestation registry id is configured | Soroban RPC `getEvents` on the Attestation Registry; its `get_verifier`, once, for a verifier whose registration was never seen                                                                                                                                                                                                                                                              | `VerificationAttestation`, `Verifier`, cursor `verification`                                                                                                                                                                                                                                                           |
| 3   | **deployment**         | Every tick                                                                     | Horizon `/accounts/{pubkey}/operations` for every `Wallet` row — paginated backward from `Wallet.deploymentCursor` (50/page, up to 10 pages/tick) until fully backfilled, then paginated forward from `Wallet.deploymentWatermark` — plus a transaction fetch per contract-creation op, and one Soroban RPC `getLedgerEntries` per newly discovered contract to read its instance executable | `Contract` (incl. `wasmHash`/`executableType`/`wasmHashCheckedAt`), `ContractWasmVersion` (first hash of a WASM contract), `Wallet.deploymentCursor`/`deploymentBackfilledAt`/`deploymentWatermark`, clears `Wallet.indexRequestedAt`                                                                                  |
| 4   | **activity**           | Every tick                                                                     | Postgres `ContractInvocation` rows (no network call) for every `Contract` whose newest snapshot is older than 5 min; a contract with no captured invocations gets no snapshot                                                                                                                                                                                                                | `ContractSnapshot`                                                                                                                                                                                                                                                                                                     |
| 5   | **operations**         | Every tick                                                                     | Horizon `/accounts/{pubkey}/operations` for every `Wallet` — newest-first until an operation that is already stored, plus a backward walk from `Wallet.operationsCursor` (50/page, up to 10 pages/tick) until the retention cutoff or the end of the wallet's history                                                                                                                        | `Operation` (invocations only); `Wallet.operationsCursor` after every page of the walk, and `Wallet.operationsBackfilledAt` when it ends                                                                                                                                                                               |
| 6   | **invocations**        | Every tick, skipped when `INDEXER_CAPTURE_INVOCATIONS=false`                   | Soroban RPC `getEvents` on discovered contracts, plus `getTransaction` for each invocation transaction hash to parse envelope XDR, function, footprints, modified ledger keys (`changed`), and cross-contract call edges                                                                                                                                                                     | `ContractInvocation` rows keyed by `${txHash}:${opIndex}`; `ContractInvocationGap` for ledger ranges it skipped (see below); `Contract.invocationsReadThrough`                                                                                                                                                         |
| 7   | **executable-refresh** | Periodic (`INDEXER_EXECUTABLE_REFRESH_MS`, default 6h)                         | Soroban RPC `getLedgerEntries` for contracts where `wasmHashCheckedAt` is null or older than the refresh interval (batched, at most 100 keys per call)                                                                                                                                                                                                                                       | `Contract.wasmHash`, `Contract.wasmHashCheckedAt`, `ContractWasmVersion`                                                                                                                                                                                                                                               |
| 8   | **prune**              | Periodic (`INDEXER_PRUNE_INTERVAL_MS`, default 1h)                             | `Operation`, `ContractSnapshot`, `ContractInvocation`, `PairingState`, `ContractInvocationGap`                                                                                                                                                                                                                                                                                               | Deletes historical `Operation` and `ContractSnapshot` records older than retention windows, prunes `ContractInvocation` rows exceeding `INDEXER_INVOCATIONS_MAX_PER_CONTRACT`, deletes expired `PairingState` older than 24h, and deletes `ContractInvocationGap` rows detected before the operations retention cutoff |

Notes that matter in production:

- **Cadence is per tick, not per worker.** There is no independent scheduling — a slow
  Horizon makes every worker late. The only intra-tick throttle is a fixed 100 ms sleep
  between Horizon calls in the deployment and operations workers.
- **The activity worker has its own freshness gate**: a contract is re-snapshotted only
  when its latest `ContractSnapshot` is older than **5 minutes**, so `snapshotsWritten: 0`
  on a tick is normal, not a fault.
- **Activity counts come from `ContractInvocation`, not Horizon** (Horizon rejects
  `forAccount(C…)` with HTTP 400). Per contract: `txCount24h` / `txCountTotal` are distinct
  `txHash` values (one transaction with several invocations counts once), `lastActivity` is
  the newest `createdAt`, and `countedSince` the oldest. `totalIsFloor` is true when the
  contract's rows are at `INDEXER_INVOCATIONS_MAX_PER_CONTRACT`, so the total is a lower
  bound. A contract with no captured rows gets no snapshot: the worker never writes zeros for
  "could not measure". Snapshots with a null `countedSince` predate this and are all zeros.
- **Ledgers the invocations worker skipped are recorded in `ContractInvocationGap`.** The
  worker resumes each contract from its newest stored invocation, or reads the whole window
  when it has none. It never starts before the window's edge, `INDEXER_EVENT_WINDOW_LEDGERS`
  behind the tip, because the RPC cannot be relied on to serve older ledgers. Earlier runs
  read the contract up to its `invocationsReadThrough` (§2). Whatever lies before the start
  but past both that and the newest invocation was never read, and that stretch is written
  as one row: `fromLedger` to `toLedger`, inclusive, with `detectedAt`. A contract that only
  goes quiet gets no gap. One appears when the indexer was down or behind for longer than
  the window. A contract that emits more events per tick than the worker's one page of 100
  holds falls behind on its own, and once it is out of the window it gets one every tick.
  The row is written once the read from the edge has worked. Unlike the upserts below, it is an insert that skips a duplicate
  `(contractId, fromLedger)`. The same start comes back only when that contract's last run
  failed before saving its read-through, and then the existing row is extended to the new
  edge, with a new `detectedAt`.

  No invocation inside a gap was captured, so a contract's `txCount24h` and `txCountTotal`
  are lower bounds for any window that overlaps one of its gaps, even when `totalIsFloor` is
  false. To tell whether a window is partial, look for a gap of that contract with
  `detectedAt` after the window's start. A gap is recorded only once it has ended, with
  `toLedger` about `INDEXER_EVENT_WINDOW_LEDGERS` before the tip at `detectedAt` (about 11
  hours at the default). So this can flag a gap that ended just before the window, but it
  does not miss one that overlaps it, whether the window ends now or earlier. #1172's
  `activity_window_partial` flag can use this rule. A contract's first read, before it has
  a read-through, is not a gap.

  Gap rows are pruned with operations (`INDEXER_OPERATIONS_RETENTION_DAYS`, see
  [`RETENTION.md`](RETENTION.md)). At the default of 90 days that outlasts a 30-day window;
  below 30, gaps that could still mark one partial are pruned. It does not cover the total
  "since `countedSince`": invocation rows are capped by count, not age, so `countedSince`
  can be older than the retention, and once a gap inside that span is pruned the total
  looks complete again.

  Known limits: a contract that already had invocations when this shipped has no
  `invocationsReadThrough` yet, so its first run only saves it and records no gap. A run
  that stores some of a contract's invocations and then fails leaves the read-through
  behind them, so a gap the next run records can take in ledgers that run did read: it
  overstates what was missed, and never hides any of it.

- **Everything is idempotent.** All writes are `upsert`s keyed on a natural id
  (`Profile.handle`, `Wallet.pubkey`, `Contract.address`, `Operation.id` = the Horizon
  operation id). Re-running over the same ledger range cannot duplicate rows.
- **`released` / `revoked` events delete the `Wallet` row**, which cascades to that
  wallet's `Contract`, `Operation` and snapshot rows. The `Profile` row survives.

### The registry event contract

The attestation worker decodes events shaped as:

```
topics = [ symbol("claimed" | "released" | "revoked" | "transferred"), string(handle) ]
data   = address(wallet) for single-wallet events, and [old_owner, new_wallet] for transferred
```

Anything else is skipped silently. See the
[identity-registry README](../packages/contracts/identity-registry/README.md) for the
contract's own method and event reference.

### The attestation registry event contract

The verification worker reads a different contract, the attestation registry
(`packages/contracts/attestation-registry`). It has nothing to do with the
attestation worker above, which follows handle claims. It decodes:

```
topics = [ symbol("verifier_registered"), address(verifier) ],                 data = string(handle)
topics = [ symbol("attested"), bytes32(wasm_hash), address(verifier) ],        data = Attestation
topics = [ symbol("revoked"), bytes32(wasm_hash), address(verifier) ],         data = Method
topics = [ symbol("verifier_suspended"|"verifier_unsuspended"), address(verifier) ], data = void
```

Each `attested` event is one `VerificationAttestation` row, with the id
`{txHash}:{eventIndex}`. Rows are never deleted: attesting again for the same hash
and method sets `supersededAt` on the row before it, and `revoked` sets `revokedAt`.
A row is current while both are null. `method` and `result` are stored as the
snake_case strings of `packages/types/src/attestation-enums.ts`.

When the cursor falls out of event retention, the worker logs `verification.gap`,
fails its heartbeat with the ledgers it could not read, and carries on from the near
edge of the window on the next tick.

### Executable refresh and upgrade detection

The hash is first recorded at **discovery**: the deployment worker reads the new instance's executable in the same tick it finds the contract, so a live deployment gets `wasmHash` (plus its first `ContractWasmVersion` row) or `executableType: 'stellar_asset'` without waiting for a refresh pass. Contracts whose instance is already archived — most of what #372's backward walk recovers — are stored with a `null` hash and `wasmHashCheckedAt`, which is what makes them due for the worker below on its next run.

The **executable-refresh** worker ensures contracts have their current WASM hash populated and detects code upgrades over time:

- On each tick, it queries `Contract` rows where `wasmHashCheckedAt` is `null` (backfill) or older than `INDEXER_EXECUTABLE_REFRESH_MS` (default 6h).
- Instance keys are batched in calls to Soroban RPC `getLedgerEntries` with at most 100 keys per request.
- When an updated WASM hash is detected, it logs `deployments.wasmChanged` (`{ contract, from, to }`), updates `Contract.wasmHash`, and upserts a `ContractWasmVersion` history row (`observedLedger` records the RPC tip when the hash was noticed).
- Before writing that row it tries to find **who upgraded the contract**; see [Upgrade attribution](#upgrade-attribution) below.
- When an instance is archived or missing from the RPC, the previous hash is preserved and `wasmHashCheckedAt` is bumped so the worker does not get stuck in a tight retry loop.

#### Upgrade attribution

Each `ContractWasmVersion` row can say which transaction put that code there: `upgradeTxHash`, `upgradeLedger`, `upgradedBy` (the transaction's source account) and `attribution`. The four are set together or not at all.

- **`attribution = 'deploy'`.** The first row, written at discovery, is the deployed code. It carries the deploy transaction and the deployer, the same `deployTxHash` and `deployerPubkey` as the `Contract` row.
- **`attribution = 'invocation'`.** When the refresh worker sees a new hash, it looks for the upgrade among the transactions the invocations worker already captured:
  1. It takes the contract's successful `ContractInvocation` rows created since the previous `wasmHashCheckedAt` whose `changed` keys include the instance entry (`new Contract(address).getFootprint()`), newest first, at most 10.
  2. It fetches each with `getTransaction` and reads the instance entry from the result meta, before and after the transaction.
  3. The first candidate whose executable was **not** the new hash before and **is** after supplies the fields.
  - A key match alone is not enough: instance-storage writes touch the same entry. Checking the "after" side alone is not enough either, since a storage write made after the upgrade also leaves the new hash in place.
- **Otherwise the fields stay null; they are never guessed.** The version row is still written. This happens when:
  - no candidate confirms (`executableRefresh.upgradeUnattributed`);
  - a candidate's `getTransaction` fails or comes back `NOT_FOUND`. The search stops there, because a newer transaction that can't be read could be the upgrade (`executableRefresh.attributionFailed`).

Blind spots. An upgrade stays unattributed when:

- **its transaction was never captured.** Invocations are found through events (`workers/invocations.ts`), so an upgrade transaction that emits no event for the contract has no `ContractInvocation` row. The same goes for every upgrade while `INDEXER_CAPTURE_INVOCATIONS` is off.
- **its transaction is older than the RPC's retention** when the refresh runs.
- **it was captured only after the refresh saw the new hash.** The invocations worker runs earlier in the same tick, so this needs it to be behind.

Rows written before #1233 keep null fields.

### Daily usage (`ContractUsageDaily`)

`ContractInvocation` rows do not last: each contract keeps only its newest `INDEXER_INVOCATIONS_MAX_PER_CONTRACT` (1,000 by default). So counts "over time" (the grant-reviewer evidence, #1172) come from `ContractUsageDaily`, one row per contract and UTC day. Each row holds:

- `invocations`: distinct transactions;
- `failedInvocations`;
- `distinctSourceAccounts`;
- `firstLedger` and `lastLedger`;
- `partial`.

**How it is filled:**

- **Each activity run.** The activity worker recomputes every day the contract still has rows for, whole, from those rows. Days whose numbers would not change are not written.
- **Before pruning.** The prune worker rolls a contract up **just before** it deletes that contract's rows over the cap, so a day is never pruned before it is rolled up. This matters because the activity worker skips a contract with a fresh snapshot, and runs before the invocations worker in each tick. If that roll-up fails, the contract's rows are left for the next pass (`prune.usageRollupFailed`).
- **Merging with what is stored.** A recomputed day is merged with the stored one: counts and `lastLedger` keep the larger value, `firstLedger` the smaller. A day whose oldest rows have been pruned therefore keeps the counts it had while they existed, instead of shrinking. Rerunning on the same rows writes nothing.

**`partial` days.** A day is `partial`, so its counts are a lower bound, when:

- it is today;
- it is the contract's first captured day (capture began during it, or before);
- a `ContractInvocationGap` may fall inside it. Ledgers don't map to days exactly, so a day's ledgers are taken to run from after the previous captured day's last ledger to before the next one's first, and a gap between two days marks both.

**Limits:**

- `distinctSourceAccounts` counts **transaction source accounts**. Calls a relayer submits for its users count once, as the relayer.
- Only captured calls are counted. Invocations are found through events (`workers/invocations.ts`), so a call that emits no event for the contract is missed. So is every call while `INDEXER_CAPTURE_INVOCATIONS=false`.
- **A fee-bumped transaction is not captured at all today.** The invocations worker cannot read a fee-bump envelope, and skips it as `invocations.malformedTxStructure`. Its calls are not counted.
- A `partial` day is a lower bound. So is any day before the table existed: it starts from the rows still stored when it is first filled.

The rows are never pruned by the other retention settings. `INDEXER_USAGE_RETENTION_DAYS` (default `0`, keep them all) sets how many days to keep.

---

## 2. Cursors and resumption

Two kinds of cursor exist. The `IndexerCursor` table holds one **global** row per cursor,
`id` is the name:

| Cursor id      | Written by                                                           | Value                                                                                                                                           | Used for                                                                                                                                     |
| -------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `main`         | end of each tick, **only if** the deployment worker saw a ledger > 0 | highest ledger sequence observed while scanning wallet operations                                                                               | Only as a "have we ever run" marker. **It is not a resume point** for any per-wallet scan; see the per-wallet backfill state below for that. |
| `attestation`  | end of the attestation worker, whenever the RPC call succeeded       | `latestLedger` reported by the last `getEvents` response                                                                                        | The real resume point. Next tick reads from `lastLedger + 1`.                                                                                |
| `verification` | end of the verification worker, and when it finds a gap              | `latestLedger` of the last `getEvents` response; one below the last event read when the page cap stopped it; the window's near edge after a gap | The next tick reads from `lastLedger + 1`.                                                                                                   |

Deployment backfill is tracked **per wallet** instead, on the `Wallet` row itself
(`deploymentCursor`, `deploymentBackfilledAt`, `deploymentWatermark`) — a single global
position can't tell you
where any one wallet's own backfill stands, and wallets get linked at different times.
`deploymentCursor` is the Horizon `paging_token` of the oldest operation walked back to so
far; `null` means backfill hasn't started. The deployment worker resumes the backward walk
from exactly that point (Horizon's own `?cursor=` param), up to 10 pages of 50 operations per
tick, and sets `deploymentBackfilledAt` once Horizon returns an empty page — meaning the
wallet's entire history has been walked. Both the cursor and the watermark are written
**after every page**, not once at the end of the tick, so a crash mid-walk costs one page
rather than up to ten.

From then on the worker walks _forward_ instead, from `deploymentWatermark` — the
`paging_token` of the newest operation it has actually examined. The first post-backfill
tick has no watermark yet, so it reads one bounded newest-first page to establish one, and
every tick after that resumes from it.

A fixed "newest 200 each tick" check was the obvious design here and is wrong: that window
is anchored to _now_ rather than to how far the worker got, so a wallet that accumulates
more than 200 operations between two ticks loses whatever fell out of it — permanently,
since the backward walk is already finished and never revisits. A deploy script, a busy
testnet key, or a long idle interval all reach that, and the symptom is invisible (the
profile quietly misses contracts). Anchoring to the watermark is what closes it.

A wallet with a deep history therefore backfills over several ticks rather than either
being silently truncated at 200 operations or re-scanning its full history on every tick,
and a busy wallet cannot outrun the forward scan afterwards.

The operations worker tracks its own backfill on the `Wallet` row too, with
`operationsCursor` and `operationsBackfilledAt`. Each tick it reads a wallet newest-first
until it reaches an operation it has already stored, which picks up new activity. Then it
resumes a backward walk from `operationsCursor`, up to 10 pages of 50 operations, and
writes the cursor after every page. The walk ends at the first operation older than the
retention cutoff (`INDEXER_OPERATIONS_RETENTION_DAYS`), or at the end of the wallet's
history, and sets `operationsBackfilledAt`. From then on only the newest-first check runs.

A wallet whose walk has not started (`operationsCursor` is `null`) gets the walk alone,
since it starts at the newest operation anyway. That includes every wallet that was
indexed before these columns existed, so the first ticks after that upgrade walk each
wallet once more from the top.

Without the walk a wallet's history stopped at the first tick's page cap: 500 operations
of any type, of which only the invocations are stored. Every later tick stopped on its
first page, at the newest stored row, so anything older was never read, even inside the
retention window, and the profile's counts were short without saying so. Until
`operationsBackfilledAt` is set a wallet's counts are still a lower bound.

Two limits remain. The page cap counts operations of every type, so a wallet with many
payments takes more ticks to walk than its invocation count suggests. And the
newest-first check has no watermark of its own, unlike the deployment worker: it stops
at the newest stored row or after 10 pages, so a wallet that gains more than 500
operations between two ticks still loses the ones below that window.

The invocations worker keeps how far it has read each contract on the `Contract` row:
`invocationsReadThrough`, saved at the end of the contract's run when nothing in it threw.
It is the tip of the node that answered `getEvents`, or, when the page came back full, one
below the last event's ledger, since a page can end part-way through a ledger. It is not a
resume point: the worker resumes from the contract's newest stored invocation, which can
still pass over the rest of the ledger a full page ended in; that predates gap recording
and is not recorded as a gap. The read-through is what separates a stretch that was read
from one that never was, which is a gap (§1). Read means fetched, not captured: a
transaction the worker skips and logs, such as `invocations.getTransactionFailed`, still
counts as read. Because the read-through is per contract, a busy or failing contract
affects only its own gaps. `null` until the contract's first read.

Consequences worth knowing before an incident:

- **The attestation cursor is the only thing that must not be lost.** Delete it and the
  worker cold-starts (see below); set it too high and it stalls (see troubleshooting).
- It is advanced to the RPC's `latestLedger` even when zero matching events were found,
  so a healthy idle indexer still shows the cursor climbing every tick.
- On an RPC failure the cursor is deliberately **left untouched** and the same window is
  retried next tick — no events are skipped by a transient outage.
- If every Horizon scan fails, `highestLedger` stays 0 and the `main` row is never
  created. Nothing reads it as a resume point, so this is harmless.

### Cold start (the ledger window)

With no `attestation` row, the worker asks the RPC for the current ledger and starts at
`latestLedger - INDEXER_EVENT_WINDOW_LEDGERS`, floored at 1. The default is **8000 ledgers**,
roughly **11 hours** at ~5 s/ledger.

That default is a deliberate, empirically-verified margin, not a round guess. Public Soroban
RPC nodes retain only a bounded event history, and testnet's advertised figure (~24h) turns
out to overstate what a single `getEvents` call actually returns: bisecting against
`https://soroban-testnet.stellar.org` found the practical limit is roughly **10,700 ledgers
(~15h)** — past that, `startLedger` still returns a valid `200 OK` with `events: []`, not an
error. **There is nothing to catch.** A window sized to the advertised 24h looks correct and
silently drops everything older than the actual ~15h floor.

For a _resuming_ worker this is no longer fatal: when the stored cursor has fallen further
behind the tip than `INDEXER_EVENT_WINDOW_LEDGERS`, the worker does not read events at all —
it **reconciles against contract state** instead (sweeps every handle the database knows
through `resolve`, applying claims, transfers and releases idempotently), cross-checks the
registry's `count()` and logs an error naming the shortfall when bindings exist on-chain
that the database has never seen, then resumes the cursor from the near edge of the
servable window — so the next tick replays the still-readable tail of events
(idempotently) and picks up claims of handles the sweep could not know about. Recovery
needs no manual database edit. What remains unrecoverable from this endpoint is a
never-seen handle claimed in the truly unservable middle of the gap — those take the
archival-RPC backfill below, and the `count()` cross-check tells you whether any exist.

`8000` leaves real margin below that floor. **A first run therefore only sees the last ~11
hours of claims** — bindings older than the window are not reconstructed, and cannot be, from
this endpoint. If you need the complete history, replay it from an archive/full RPC node (set
`INDEXER_RPC_URL`) that actually retains it — raising `INDEXER_EVENT_WINDOW_LEDGERS` against
the _public_ endpoint does not help, it just silently truncates further out. Otherwise, accept
that older bindings are missing and let on-chain events accumulate from now on.

Each `getEvents` call returns at most **200 events**, so the worker pages: it follows the
`cursor` in each response until a page comes back short, and only then moves its own cursor
to `latestLedger`. One tick reads at most ten pages (2,000 events). If it stops at that cap
it saves the ledger below the last event it read instead, and the next tick carries on from
there. That re-reads one ledger, which is harmless, because applying an event twice changes
nothing.

### Why the web app cares

The public directory at `/handles` reads the bindings this worker writes whenever the web
app has a `DATABASE_URL`, and falls back to its own cursor-less `getEvents` scan only when
it does not. That fallback carries the same ~11h horizon described above, with none of the
accumulation: it re-derives the whole list on every request, so handles claimed before the
window disappear from the page permanently while the contract's `count()` keeps counting
them. Provisioning this indexer is what makes the directory durable — see
[`apps/web/lib/directory.ts`](../apps/web/lib/directory.ts).

---

## 3. Configuration

Read once at startup in [`src/config.ts`](../apps/indexer/src/config.ts) — every change
requires a restart.

| Variable                               | Default                                                     | Meaning                                                                                                                                                                                               |
| -------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                         | — (**required**)                                            | Postgres connection string. Missing → immediate fatal exit.                                                                                                                                           |
| `INDEXER_NETWORK`                      | `testnet`                                                   | Recorded on `Contract.network`. Does **not** change which endpoints are used, but the indexer refuses to start if the network and endpoint URLs disagree (`assertNetworkUrls` in `network-guard.ts`). |
| `INDEXER_HORIZON_URL`                  | `https://horizon-testnet.stellar.org`                       | Horizon endpoint. HTTP (non-TLS) is rejected. Must match `INDEXER_NETWORK`.                                                                                                                           |
| `INDEXER_RPC_URL`                      | `https://soroban-testnet.stellar.org`                       | Soroban RPC endpoint for the event stream and transaction details. Must match `INDEXER_NETWORK`.                                                                                                      |
| `INDEXER_TICK_INTERVAL_MS`             | `30000`                                                     | Sleep between ticks in milliseconds. Must be an integer of at least `1000` (1 s).                                                                                                                     |
| `INDEXER_LOG_LEVEL`                    | `info`                                                      | `debug` \| `info` \| `warn` \| `error`.                                                                                                                                                               |
| `INDEXER_REGISTRY_CONTRACT_ID`         | falls back to `NEXT_PUBLIC_IDENTITY_REGISTRY_ID`, then `''` | Identity Registry `C…` id. Empty → attestation worker no-ops.                                                                                                                                         |
| `INDEXER_ATTESTATION_REGISTRY_ID`      | falls back to `ATTESTATION_REGISTRY_ID`, then `''`          | Attestation Registry `C…` id. Empty → verification worker no-ops.                                                                                                                                     |
| `INDEXER_EVENT_WINDOW_LEDGERS`         | `8000`                                                      | Cold-start lookback, in ledgers. Must be an integer of at least `1`. Larger values silently under-scan against the public RPC (see §Cold start).                                                      |
| `INDEXER_OPERATIONS_RETENTION_DAYS`    | `90`                                                        | Maximum age in days for indexed `Operation` rows, and for `ContractInvocationGap` rows by `detectedAt` (§1). `0` disables pruning and retains indefinitely. Must be an integer of at least `0`.       |
| `INDEXER_SNAPSHOTS_RETENTION_DAYS`     | `30`                                                        | Maximum age in days for `ContractSnapshot` rows. `0` disables pruning and retains indefinitely. Must be an integer of at least `0`.                                                                   |
| `INDEXER_USAGE_RETENTION_DAYS`         | `0`                                                         | Days of `ContractUsageDaily` rows to keep. `0` (the default) keeps them all; no other retention setting prunes them.                                                                                  |
| `INDEXER_CAPTURE_INVOCATIONS`          | `true`                                                      | When `false`, disables the invocations worker and skips `ContractInvocation` indexing.                                                                                                                |
| `INDEXER_INVOCATIONS_MAX_PER_CONTRACT` | `1000`                                                      | Cap on the number of `ContractInvocation` rows kept per contract. Must be an integer of at least `1` (see [#965](https://github.com/blockchain-maxis/signet/issues/965)).                             |
| `INDEXER_PRUNE_INTERVAL_MS`            | `3600000`                                                   | Interval between background pruning passes in milliseconds (default: 1h). Must be an integer of at least `60000` (1 min).                                                                             |
| `INDEXER_EXECUTABLE_REFRESH_MS`        | `21600000`                                                  | Interval between executable refresh passes in milliseconds (default: 6h). Must be an integer of at least `60000` (1 min).                                                                             |
| `INDEXER_LIVENESS_FILE`                | `/tmp/indexer-alive`                                        | File path written at the end of every tick, whose mtime is read by Docker `HEALTHCHECK`.                                                                                                              |
| `INDEXER_LIVENESS_MAX_AGE_MS`          | `120000`                                                    | How long without a finished tick before the indexer counts as unhealthy, for the Docker `HEALTHCHECK` and `GET /healthz`. Must be an integer of at least `1000`.                                      |
| `INDEXER_METRICS_PORT`                 | unset (off)                                                 | Port for the opt-in [metrics endpoint](#metrics): `GET /metrics` and `GET /healthz`. `0` picks a free port. Must be an integer from `0` to `65535`.                                                   |
| `INDEXER_METRICS_HOST`                 | `127.0.0.1`                                                 | Address the metrics endpoint binds to. Set `0.0.0.0` only where a scraper on another host needs it and the port is not public.                                                                        |

> The indexer reads `INDEXER_HORIZON_URL` / `INDEXER_RPC_URL`, **not** the
> `STELLAR_HORIZON_URL` / `SOROBAN_RPC_URL` pair used by the web app and the deploy
> script. Setting only the latter leaves the indexer silently pointed at testnet.

### Metrics

The `tick.summary` line ([§5](#5-reading-the-logs)) needs a log pipeline before it can be
graphed or alerted on. Where there is none, set `INDEXER_METRICS_PORT` and the indexer serves
the same numbers from `node:http` (no extra dependency), bound to `INDEXER_METRICS_HOST`:

- `GET /metrics`: the Prometheus text format (`text/plain; version=0.0.4`).
- `GET /healthz`: `200` when the last tick finished within `INDEXER_LIVENESS_MAX_AGE_MS`,
  `503` before the first tick and once one is overdue. The body is
  `{"ok","lastTickAgeMs","maxAgeMs"}`. Like the liveness file, it says the loop is turning,
  not that the workers succeeded.

Everything is in memory and starts from zero on a restart. With the endpoint off nothing is
counted, and the extra cursor-lag read below is not made.

| Metric                                                         | Type    | Meaning                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signet_indexer_ticks_total`                                   | counter | Ticks finished.                                                                                                                                                                                                                                                                                                     |
| `signet_indexer_tick_duration_seconds`                         | gauge   | How long the last tick took (`durationMs` of `tick.summary`).                                                                                                                                                                                                                                                       |
| `signet_indexer_last_tick_timestamp_seconds`                   | gauge   | Unix time the last tick finished. `time() - this` is the staleness `/healthz` checks.                                                                                                                                                                                                                               |
| `signet_indexer_<count>_total`                                 | counter | One per `tick.summary` count, summed over ticks: `wallets_scanned`, `events_decoded`, `contracts_found`, `wallets_stopped`, `ops_upserted`, `invocations_upserted`, `gaps_recorded`, `snapshots_written`, `wasm_changed`, `ops_pruned`, `snapshots_pruned`, `invocations_pruned`, `pairings_pruned`, `gaps_pruned`. |
| `signet_indexer_worker_failures_total{worker}`                 | counter | Calls of each worker that threw (`worker.failed`), `0` for every worker that ran. `worker="cursor"` is the save of the `main` cursor.                                                                                                                                                                               |
| `signet_indexer_worker_last_success_timestamp_seconds{worker}` | gauge   | Unix time each worker last finished without throwing.                                                                                                                                                                                                                                                               |
| `signet_indexer_cursor_lag_ledgers{cursor}`                    | gauge   | Soroban RPC's latest ledger minus each `IndexerCursor.lastLedger`, read after every tick. A failed read logs `metrics.cursorLagFailed` and keeps the last values.                                                                                                                                                   |

Good first alerts: `time() - signet_indexer_last_tick_timestamp_seconds > 120`,
`increase(signet_indexer_worker_failures_total[15m]) > 0`, and a
`signet_indexer_cursor_lag_ledgers` that keeps growing.

The endpoint has no authentication. Keep it on `127.0.0.1`, or on a private network that
only the scraper can reach. The Dockerfile leaves `EXPOSE` commented out for that reason.

---

## 4. Running it

### Locally

```bash
pnpm install
pnpm db:up                                  # Postgres 16 on localhost:5432
pnpm db:migrate                             # apply the Prisma schema
export DATABASE_URL="postgresql://signet:signet@localhost:5432/signet"
pnpm indexer:dev                            # tsx watch — reloads on source changes
```

Useful variants:

```bash
INDEXER_LOG_LEVEL=debug pnpm indexer:dev                # per-record detail
INDEXER_TICK_INTERVAL_MS=5000 pnpm indexer:dev          # tighter loop while debugging
INDEXER_REGISTRY_CONTRACT_ID=C… pnpm indexer:dev        # exercise the attestation worker
pnpm --filter @signet/indexer start                     # no file watching (what prod runs)
```

A healthy first minute looks like this:

```json
{"ts":"…","lvl":"info","msg":"indexer.starting","network":"testnet","horizon":"https://horizon-testnet.stellar.org","rpc":"https://soroban-testnet.stellar.org","registry":"(unset)","interval":30000}
{"ts":"…","lvl":"info","msg":"db.connected"}
{"ts":"…","lvl":"info","msg":"tick.summary","walletsScanned":0,"eventsDecoded":0,"contractsFound":0,"opsUpserted":0,"snapshotsWritten":0,"failedWorkers":[],"durationMs":1841}
```

### Scheduled one-shot

`pnpm --filter @signet/indexer tick:once` (which sets `INDEXER_RUN_ONCE` to `true`) connects, runs one
tick, refreshes liveness, disconnects and exits: `0` when `failedWorkers` on `tick.summary`
is empty, `1` otherwise. There is no idle loop. Pruning runs on every one-shot, because
nothing remembers the last pass.

Every tick, in both modes, takes a Postgres advisory lock, so a scheduled run cannot
overlap a container or another run. When another process holds it the tick is skipped with
`tick.lockHeld`, and a one-shot exits `0`. The lock belongs to a database session: use a
direct or session-mode connection string, not a transaction-mode pooler.

`.github/workflows/indexer-tick.yml` runs this every 10 minutes while there is no container
host. It is a fallback, not a replacement for one: GitHub's cron is best-effort and can be
late. To turn it on, set:

| kind                            | name                                                                                                   | value                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------- |
| repository variable             | `INDEXER_CRON_ENABLED`                                                                                 | `true`                  |
| `production` environment secret | `DATABASE_URL`                                                                                         | the production database |
| secret, optional                | `INDEXER_HORIZON_URL`, `INDEXER_RPC_URL`                                                               | default: public testnet |
| variable, optional              | `INDEXER_NETWORK`, `INDEXER_REGISTRY_CONTRACT_ID`, `INDEXER_EVENT_WINDOW_LEDGERS`, `INDEXER_LOG_LEVEL` | default: see §3         |

On the web side, `INDEXER_STALE_AFTER_MS` must exceed the cron interval plus a tick, or
health will flap. The default of 10 minutes equals the interval, so raise it, for example to
`1800000` (30 minutes).

### In Docker

The image applies migrations on boot (`prisma migrate deploy`, idempotent) and then starts
the worker. **Build from the repo root** — the Dockerfile copies workspace manifests:

```bash
docker build -f apps/indexer/Dockerfile -t signet-indexer .
docker run --rm \
  -e DATABASE_URL="postgresql://signet:signet@host.docker.internal:5432/signet" \
  -e INDEXER_REGISTRY_CONTRACT_ID=C… \
  signet-indexer
```

Point `DATABASE_URL` at a reachable host — `localhost` inside the container is the
container. The process logs to stdout/stderr and expects the platform to restart it; it
does not daemonize or self-heal beyond the per-tick error handling.

**Liveness.** The image's `HEALTHCHECK` reads the modification time of a marker file
(`/tmp/indexer-alive`) that the loop rewrites at the end of every tick. The check fails
once the file is more than 120 seconds old, and three failed checks in a row, 30 seconds
apart, mark the container unhealthy. The marker says the loop is turning, and nothing
more. A tick finishes whether or not its workers succeeded, so a tick in which every
worker failed still refreshes it: a restart would not bring a database or an RPC endpoint
back, and that kind of failure is in the logs instead (`worker.failed`, and
`failedWorkers` on `tick.summary`). What the health check catches is a process wedged on a
call that never returns, which a restart does fix.

---

## 5. Reading the logs

One JSON object per line: `{"ts","lvl","msg",…fields}`. `info`/`debug` go to **stdout**,
`warn`/`error` to **stderr** — a plain `stdout`-only log pipeline will lose every failure.

The heartbeat is one `tick.summary` line per tick:

```json
{
  "lvl": "info",
  "msg": "tick.summary",
  "walletsScanned": 3,
  "eventsDecoded": 0,
  "contractsFound": 0,
  "opsUpserted": 0,
  "gapsRecorded": 0,
  "snapshotsWritten": 0,
  "failedWorkers": [],
  "durationMs": 1841
}
```

No `tick.summary` within ~`INDEXER_TICK_INTERVAL_MS + durationMs` means the process is
wedged or dead. That line is the single best thing to alert on.

`failedWorkers` lists the workers that threw during that tick, and is `[]` when none did. A
worker in the list counted as zero on the same line, so a zero beside a non-empty
`failedWorkers` is a failure and not a quiet tick. The names are `attestation`, `verification`,
`deployment`, `activity`, `operations`, `invocations`, `executable-refresh` and `prune`,
plus `cursor` for the save of the `main` cursor at the end of the tick.

`gapsRecorded` above 0 means the invocations worker fell more than
`INDEXER_EVENT_WINDOW_LEDGERS` behind for that many contracts and recorded the ledgers it
could not read in `ContractInvocationGap` (see §1). Usage counts of those contracts are
lower bounds for any window that overlaps a gap. `gapsPruned` counts the gap rows the prune
worker deleted.

| Line                                                                                        | Level                         | Means                                                                                                                                                                                                                                                                                     | Action                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `indexer.starting`                                                                          | info                          | Boot. Echoes network, endpoints, registry id (`(unset)` if none), tick interval.                                                                                                                                                                                                          | Check the echoed config is what you expect.                                                                                                                                                                                                                                       |
| `db.connected` / `db.disconnected`                                                          | info                          | Prisma connected / clean shutdown.                                                                                                                                                                                                                                                        | —                                                                                                                                                                                                                                                                                 |
| `tick.summary`                                                                              | info                          | Healthy heartbeat.                                                                                                                                                                                                                                                                        | Alert on absence, not on zeros.                                                                                                                                                                                                                                                   |
| `attestation.done`                                                                          | debug                         | Event window processed; `throughLedger` is the new cursor, `pages` the `getEvents` pages read, and `moreToRead` is true when the page cap stopped the tick with events left.                                                                                                              | Confirms the cursor is advancing.                                                                                                                                                                                                                                                 |
| `attestation.stalled`                                                                       | warn                          | One ledger holds more registry events than a whole tick reads, so the cursor cannot advance past it.                                                                                                                                                                                      | Should not happen at real volumes. If it does, the page cap in `attestation.ts` needs raising.                                                                                                                                                                                    |
| `attestation.applied`                                                                       | debug                         | One binding applied.                                                                                                                                                                                                                                                                      | —                                                                                                                                                                                                                                                                                 |
| `attestation.fetchFailed`                                                                   | **error**                     | RPC call failed; cursor left in place, window retried next tick.                                                                                                                                                                                                                          | Isolated → ignore. Repeating → §6.                                                                                                                                                                                                                                                |
| `attestation.latestLedgerFailed`                                                            | **error**                     | Soroban RPC did not answer `getLatestLedger`, even after retries. Nothing is read this tick, the cursor stays put, and the other workers still run.                                                                                                                                       | Isolated → ignore. Repeating → the RPC endpoint is down or unreachable.                                                                                                                                                                                                           |
| `attestation.reconcileFailed`                                                               | **error**                     | The cursor fell outside event retention and rebuilding bindings from contract state failed. The cursor is left in place and the reconcile is retried next tick.                                                                                                                           |
| `verification.gap`                                                                          | **error**                     | The cursor fell out of event retention: `fromLedger` to `toLedger` were not read. Run `backfill:attestations` (§7).                                                                                                                                                                       |
| `verification.stalled`                                                                      | warn                          | One ledger holds more registry events than a whole tick reads, so the cursor cannot advance past it.                                                                                                                                                                                      |
| `verification.foreignEvent`                                                                 | warn                          | The RPC returned an event of another contract; skipped.                                                                                                                                                                                                                                   |
| `verification.done` / `verification.applied` / `verification.ignored` / `verification.skip` | debug                         | Window processed; one event stored; one event with nothing to store; no registry id configured.                                                                                                                                                                                           |
| `pairing.linkStarted`                                                                       | info                          | A registry event named a handle↔wallet pairing and is about to be applied.                                                                                                                                                                                                                | The head of the audit trail for one binding.                                                                                                                                                                                                                                      |
| `pairing.linkCompleted`                                                                     | info                          | The binding was written. Carries `handle` and the public `wallet`.                                                                                                                                                                                                                        | Retain these — this is how an account becomes attributed to a person.                                                                                                                                                                                                             |
| `pairing.unlinked`                                                                          | info                          | A binding was dropped. `reason` is `released`, `revoked`, `transferred` or `no-longer-bound`.                                                                                                                                                                                             | Expected after a release; unexpected ones are worth investigating with the `wallet` field.                                                                                                                                                                                        |
| `pairing.linkRejected`                                                                      | **warn**                      | A registry event could not be decoded, so no pairing was applied. `reason: undecodable-event`.                                                                                                                                                                                            | Repeating → the contract emits a shape this build does not know; check the registry version.                                                                                                                                                                                      |
| `deployments.txFetchFailed`                                                                 | **warn**                      | One transaction couldn't be fetched; that contract is skipped this tick.                                                                                                                                                                                                                  | Self-heals; a permanent one means the tx is outside Horizon's retention.                                                                                                                                                                                                          |
| `deployments.executableUnavailable`                                                         | debug / **warn** with `error` | The contract was recorded but its executable wasn't read: archived instance (debug) or a failed RPC read (warn). **The `Contract` row still exists**, only `wasmHash` is null.                                                                                                            | Expected for old deployments. A repeating `error` one means Soroban RPC is unhealthy; #416's refresh worker retries it.                                                                                                                                                           |
| `deployments.scanFailed` / `operations.scanFailed`                                          | **error**                     | Horizon scan failed for one wallet. Other wallets still run.                                                                                                                                                                                                                              | §6 — usually a missing account or a 429.                                                                                                                                                                                                                                          |
| `operations.backfillPageFailed`                                                             | **warn**                      | Horizon failed to return the next page of a wallet's backward operations walk. The walk stops for this tick and resumes from the saved cursor next tick.                                                                                                                                  |
| `registryRead.countFailed`                                                                  | **warn**                      | Reading the registry's binding count failed during a reconcile, so the count check against the database is skipped.                                                                                                                                                                       |
| `deployments.wasmChanged`                                                                   | info                          | An updated WASM hash was detected on chain for a contract during executable refresh. Carries `contract`, `from`, `to`.                                                                                                                                                                    | Informational. Updates `Contract.wasmHash` and records a `ContractWasmVersion` row.                                                                                                                                                                                               |
| `deployments.undecodedMeta`                                                                 | **warn**                      | Horizon operation had `result_meta_xdr` that could not be decoded to extract contract ID. Carries `wallet`, `count`, `metaVersions`.                                                                                                                                                      | Inspect `metaVersions`; may require SDK or parser update for new protocol versions.                                                                                                                                                                                               |
| `invocations.contractScanFailed`                                                            | **error**                     | Soroban RPC or database storage failed for one contract during invocation indexing. Other contracts continue.                                                                                                                                                                             | §6 — isolated → ignore. Repeating → investigate RPC connectivity or database health.                                                                                                                                                                                              |
| `invocations.latestLedgerFailed`                                                            | **error**                     | Soroban RPC failed `getLatestLedger` during invocation scan. Cursor is not advanced; worker retries next tick.                                                                                                                                                                            | Isolated → ignore. Repeating → Soroban RPC endpoint is down or unreachable.                                                                                                                                                                                                       |
| `invocations.gap`                                                                           | **warn**                      | A contract's read started at the window's edge, and the stretch before it, past both its newest stored invocation and its `invocationsReadThrough`, was never read. Carries `contract`, `fromLedger`, `toLedger`: that stretch, recorded in `ContractInvocationGap`. Logged once per gap. | The indexer was down or behind for longer than the window. If it repeats every tick for one contract, that contract emits more events per tick than one page of 100 holds. Those invocations are not captured, and the contract's counts over that stretch are lower bounds (§1). |
| `invocations.gapExtended`                                                                   | debug                         | The contract's last run failed after writing its gap, so the same gap was moved up to the new window edge. Carries `contract`, `fromLedger`, `toLedger`.                                                                                                                                  | Look for `invocations.contractScanFailed` on that contract in the run before.                                                                                                                                                                                                     |
| `invocations.getTransactionFailed`                                                          | **warn**                      | Soroban RPC failed the `getTransaction` call for an event's transaction hash. That transaction is skipped this pass.                                                                                                                                                                      |
| `invocations.txExpired`                                                                     | debug                         | Transaction is older than Soroban RPC retention window (RPC returned not-found / expired).                                                                                                                                                                                                | Normal for transactions beyond RPC retention.                                                                                                                                                                                                                                     |
| `invocations.missingEnvelopeXdr`                                                            | **warn**                      | Transaction response from Soroban RPC did not contain an envelope XDR.                                                                                                                                                                                                                    | Check Soroban RPC version and response payload format.                                                                                                                                                                                                                            |
| `invocations.malformedEnvelopeXdr`                                                          | **warn**                      | Transaction envelope XDR could not be decoded.                                                                                                                                                                                                                                            | Possible protocol or SDK version mismatch.                                                                                                                                                                                                                                        |
| `invocations.unsupportedEnvelopeArm`                                                        | **warn**                      | Transaction envelope used an unsupported XDR union arm.                                                                                                                                                                                                                                   | Check envelope type for new transaction envelope specifications.                                                                                                                                                                                                                  |
| `invocations.malformedTxStructure`                                                          | **warn**                      | Inner transaction structure could not be parsed to extract fee source.                                                                                                                                                                                                                    | Verify transaction envelope structure.                                                                                                                                                                                                                                            |
| `invocations.failedToExtractSourceAccount`                                                  | **warn**                      | Could not extract source account address from transaction envelope.                                                                                                                                                                                                                       | Verify public key encoding or signer format.                                                                                                                                                                                                                                      |
| `invocations.extractChangedKeysFailed`                                                      | debug                         | Ledger entry changes in transaction meta could not be parsed to extract modified storage keys; `changed` is stored as null.                                                                                                                                                               |
| `invocations.unsupportedLedgerEntryArm`                                                     | debug                         | Encountered an unsupported ledger entry change type while parsing modified storage keys.                                                                                                                                                                                                  | Normal for entry types not tracked by the indexer.                                                                                                                                                                                                                                |
| `invocations.decodeFailed`                                                                  | debug                         | Soroban contract event topics or value could not be decoded.                                                                                                                                                                                                                              |
| `executableRefresh.rpcFailed`                                                               | **error**                     | Soroban RPC `getLedgerEntries` batch call failed during executable refresh. Remaining batches still run.                                                                                                                                                                                  | Isolated → ignore. Repeating → Soroban RPC issue.                                                                                                                                                                                                                                 |
| `executableRefresh.contractFailed`                                                          | **error**                     | Failed to persist updated WASM hash or bump check timestamp for a contract in the database.                                                                                                                                                                                               | Database connectivity or constraint failure. Contract retried next tick.                                                                                                                                                                                                          |
| `executableRefresh.invalidAddress`                                                          | **warn**                      | Contract address could not be parsed into a `ContractData` ledger key.                                                                                                                                                                                                                    | Check contract address format in database.                                                                                                                                                                                                                                        |
| `executableRefresh.attributionFailed`                                                       | **warn**                      | Looking up who upgraded a contract failed: a candidate `getTransaction` threw or was not `SUCCESS`, or the candidate query failed. Carries `contract`, `txHash`.                                                                                                                          | The version row is still written, unattributed. Repeating → Soroban RPC issue.                                                                                                                                                                                                    |
| `executableRefresh.upgradeUnattributed`                                                     | info                          | A new hash was recorded but no captured transaction confirmed the upgrade. Carries `contract`, `to`, `candidates`.                                                                                                                                                                        | Expected for upgrades with no event for the contract (§1, Upgrade attribution).                                                                                                                                                                                                   |
| `executableRefresh.metaUndecodable`                                                         | debug                         | A candidate transaction's result meta did not decode; it is skipped.                                                                                                                                                                                                                      | None.                                                                                                                                                                                                                                                                             |
| `prune.summary`                                                                             | info                          | Retention cleanup completed. Carries `opsPruned`, `snapshotsPruned`, `invocationsPruned`, `pairingsPruned`, `gapsPruned`.                                                                                                                                                                 | Informational. Confirms pruning is maintaining table retention bounds.                                                                                                                                                                                                            |
| `prune.operations_failed`                                                                   | **error**                     | Deleting expired `Operation` records past retention cutoff failed.                                                                                                                                                                                                                        | Check database connectivity and permissions. Retries next tick.                                                                                                                                                                                                                   |
| `prune.snapshots_failed`                                                                    | **error**                     | Deleting expired `ContractSnapshot` records past retention cutoff failed.                                                                                                                                                                                                                 | Check database connectivity and permissions. Retries next tick.                                                                                                                                                                                                                   |
| `prune.invocations_failed`                                                                  | **error**                     | Deleting excess `Invocation` records exceeding per-contract cap failed.                                                                                                                                                                                                                   | Check database connectivity and permissions. Retries next tick.                                                                                                                                                                                                                   |
| `prune.pairings_failed`                                                                     | **error**                     | Deleting expired unlinked pairings failed.                                                                                                                                                                                                                                                | Check database connectivity and permissions. Retries next tick.                                                                                                                                                                                                                   |
| `prune.gaps_failed`                                                                         | **error**                     | Deleting `ContractInvocationGap` rows detected before the operations retention cutoff failed.                                                                                                                                                                                             | Check database connectivity and permissions. Retries next tick.                                                                                                                                                                                                                   |
| `prune.usageRollupFailed`                                                                   | **warn**                      | Rolling a contract up into `ContractUsageDaily` failed just before its rows over the cap were to be deleted, so **none of its rows were deleted**. Carries `contractId`.                                                                                                                  | Self-heals next pass. Repeating → database issue.                                                                                                                                                                                                                                 |
| `prune.usage_failed`                                                                        | **error**                     | Deleting `ContractUsageDaily` days past `INDEXER_USAGE_RETENTION_DAYS` failed.                                                                                                                                                                                                            | Retried next pass.                                                                                                                                                                                                                                                                |
| `liveness.writeFailed`                                                                      | **warn**                      | Writing liveness heartbeat file (`INDEXER_LIVENESS_FILE`) failed. Indexing continues unaffected.                                                                                                                                                                                          | Check write permissions and available disk space at the configured path.                                                                                                                                                                                                          |
| `metrics.listening`                                                                         | info                          | The [metrics endpoint](#metrics) is serving; fields `host`, `port`.                                                                                                                                                                                                                       | —                                                                                                                                                                                                                                                                                 |
| `metrics.cursorLagFailed`                                                                   | **warn**                      | Reading the latest ledger or the cursors for `signet_indexer_cursor_lag_ledgers` failed. The previous values stay.                                                                                                                                                                        | Same causes as a failing attestation worker: Soroban RPC or the database.                                                                                                                                                                                                         |
| `metrics.closeFailed`                                                                       | **warn**                      | Closing the metrics endpoint at shutdown failed. Shutdown continues.                                                                                                                                                                                                                      | —                                                                                                                                                                                                                                                                                 |
| `activity.storeFailed`                                                                      | **warn**                      | Reading invocations or writing the snapshot failed for one contract; **nothing is written** for it this tick.                                                                                                                                                                             | Self-heals next tick; persistent means a database problem.                                                                                                                                                                                                                        |
| `activity.usageFailed`                                                                      | **warn**                      | The daily usage roll-up failed for one contract; its snapshot was still written.                                                                                                                                                                                                          | Self-heals: the next run, or the prune worker before it deletes, rolls the contract up again.                                                                                                                                                                                     |
| `worker.failed`                                                                             | **error**                     | A worker threw. Carries `worker` and `error`. It counts as zero this tick and is named in `failedWorkers`; the workers after it still run.                                                                                                                                                | Read `error`. It clears when the cause does; a repeat with no outage behind it is a bug.                                                                                                                                                                                          |
| `tick.pendingCheckFailed`                                                                   | **warn**                      | The check for a just-linked wallet, made every 2 s between ticks, could not query the database. The sleep carries on.                                                                                                                                                                     | Isolated → ignore. Repeating → the database is unreachable; the next tick says so too.                                                                                                                                                                                            |
| `tick.error`                                                                                | **error**                     | Something outside the workers threw and the tick was abandoned; the loop continues. A worker's own failure is `worker.failed`, not this.                                                                                                                                                  | Read the `error` field; persistent → restart.                                                                                                                                                                                                                                     |
| `indexer.shutdown` / `indexer.stopping`                                                     | info                          | Signal received / loop exited.                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                 |
| `[indexer] fatal: …`                                                                        | plain stderr                  | Startup failure. **The process exits 1.**                                                                                                                                                                                                                                                 | §6.                                                                                                                                                                                                                                                                               |

### The pairing audit trail

Linking is the operation most worth an audit trail: it is how an account
becomes attributed to a person, so a disputed or hijacked binding has to be
investigable after the fact. Every stage emits one line at `info` — not
`debug`, which production commonly switches off:

```json
{
  "lvl": "info",
  "msg": "pairing.linkCompleted",
  "outcome": "completed",
  "source": "attestation-worker",
  "handle": "alice",
  "wallet": "GCKI…PUX6U"
}
```

`source` says which tier observed it. The indexer reports the event stream
(`attestation-worker`) and a rebuild-from-contract pass (`reconcile`). The web
tier writes the CLI bindings itself (`signet link` / `signet unlink`) and
emits the same four names:

| `source`      | Event                   | When                                                                                                                                                                                                                                           | Fields                                                                                                                |
| ------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `cli-pairing` | `pairing.linkStarted`   | The CLI opened a pairing.                                                                                                                                                                                                                      | `state`, `wallet` (the key the CLI _declared_, not yet proved)                                                        |
| `cli-pairing` | `pairing.linkCompleted` | A signed challenge bound the deploy wallet to the approving profile.                                                                                                                                                                           | `state`, `profileId`, `handle`, `wallet`                                                                              |
| `cli-pairing` | `pairing.linkRejected`  | A completion was refused (`reason` is the `CompleteFailure`: `not-approved`, `expired`, `bad-challenge`, `key-mismatch`, `bad-handoff`, `replayed`, `wallet-bound-elsewhere`, …), or the developer refused in the browser (`reason: refused`). | `state`, `reason`, and `wallet` when known — the declared key before the signature is verified, the signing key after |
| `cli-unlink`  | `pairing.unlinked`      | The key holder detached their wallet. `reason: withdrawn`.                                                                                                                                                                                     | `profileId`, `handle`, `wallet`                                                                                       |
| `cli-unlink`  | `pairing.linkRejected`  | An unlink was refused; `reason` is the `UnlinkFailure` (`bad-challenge`, `replayed`, `not-linked`, `primary-wallet`).                                                                                                                          | `reason`, and `wallet` once the signature is verified                                                                 |

So a disputed terminal link is one query: every line with the `wallet`, or
the `state`, in question. The signed challenge, the poll token and the handoff
code never appear in these lines.

The fields are built by
`pairingEvent` in `@signet/types`, which **refuses** to emit a line containing
key material — a field named like a secret, or any value shaped like a Stellar
secret seed, throws rather than being logged. The trail records what is already
public: the handle, the wallet's public address, and the outcome.

The web tier reports whether pairing is operational at all: `GET /api/health`
carries `checks.pairing`, which is `down` when either the registry or Postgres
is — a binding is proved on-chain and served from the database, so it needs
both.

---

## 6. Troubleshooting

Start with the status command (reads Prisma and Soroban RPC only):

```bash
pnpm --filter @signet/indexer status          # human-readable
pnpm --filter @signet/indexer status --json   # for scripts
docker exec <container> pnpm --filter @signet/indexer status
```

Exit codes: `0` healthy, `1` `tick` stale beyond `INDEXER_STALE_AFTER_MS` (default 10 min),
`2` a worker is failing (`lastFailureAt` newer than `lastSuccessAt`), `3` an event cursor
is outside the RPC's retention window.

| Symptom                                                                                                     | Cause                                                                                                                                                             | Fix                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[indexer] fatal: Error: [indexer] DATABASE_URL is required`                                                | Env var not set.                                                                                                                                                  | Export `DATABASE_URL` before starting.                                                                                                                                                                        |
| `[indexer] fatal: PrismaClientInitializationError: Can't reach database server at …` (`errorCode: 'P1001'`) | Postgres down, wrong host/port, or `localhost` used from inside a container.                                                                                      | `pnpm db:up`; check the host is reachable from where the process runs. **Startup only** — the process exits 1 and must be restarted; a mid-run outage is logged as `worker.failed` instead and self-heals.    |
| Table-not-found / column errors from Prisma                                                                 | Migrations not applied.                                                                                                                                           | `pnpm db:migrate` locally, `pnpm --filter @signet/db run migrate:deploy` in prod (the Docker image does this on boot).                                                                                        |
| `eventsDecoded` always 0, no `attestation.*` lines even at `debug`                                          | No registry id configured — the worker returns immediately.                                                                                                       | Set `INDEXER_REGISTRY_CONTRACT_ID` (or `NEXT_PUBLIC_IDENTITY_REGISTRY_ID`) and restart. Confirm via the `registry` field on `indexer.starting`.                                                               |
| `attestation.fetchFailed` every tick, `startLedger` far above the network's current ledger                  | Cursor ahead of the chain — a DB restored from another network, or a testnet reset. Note the `error` field currently renders as `[object Object]` for RPC errors. | Compare with the live ledger, then reset: `DELETE FROM "IndexerCursor" WHERE id = 'attestation';` (cold-starts one window back) or `UPDATE "IndexerCursor" SET "lastLedger" = <n> WHERE id = 'attestation';`. |
| `attestation.fetchFailed` on a `startLedger` older than ~24 h                                               | Public RPC no longer retains that window.                                                                                                                         | Reset the cursor as above, or point `INDEXER_RPC_URL` at a full-history node.                                                                                                                                 |
| `deployments.scanFailed` / `operations.scanFailed` with `error: "Error: Not Found"` for every wallet        | Those accounts don't exist on the configured network — usually bindings from one network read against another, or unfunded/reset testnet accounts.                | Fund the accounts (friendbot on testnet) or fix `INDEXER_HORIZON_URL`. Note this also keeps the `main` cursor from ever being written.                                                                        |
| `operations.backfillPageFailed`                                                                             | **warn**                                                                                                                                                          | Horizon failed to return the next page of a wallet's backward operations walk. The walk stops for this tick and resumes from the saved cursor next tick.                                                      |
| `registryRead.countFailed`                                                                                  | **warn**                                                                                                                                                          | Reading the registry's binding count failed during a reconcile, so the count check against the database is skipped.                                                                                           |
| `scanFailed` with a 429 / rate-limit error, worsening as wallets are added                                  | Horizon rate-limits the caller IP; the built-in throttle is only 100 ms between calls, and cost grows linearly with tracked wallets and contracts.                | Raise `INDEXER_TICK_INTERVAL_MS`, or move to a dedicated/authenticated Horizon instance. Transient — failed wallets are retried next tick.                                                                    |
| `snapshotsWritten: 0` on every tick                                                                         | Every contract's snapshot is under 5 minutes old.                                                                                                                 | Normal. Only investigate if `ContractSnapshot` rows also stop appearing over a longer window.                                                                                                                 |
| Profile page shows no indexed activity with the indexer running                                             | The web app falls back to a live Horizon read (or an empty record) when the DB has no rows for a handle.                                                          | Check the handle exists in `Profile` and that `Operation` rows were written for its wallet.                                                                                                                   |
| The same worker in `failedWorkers` on every `tick.summary`                                                  | That worker throws before it can deal with the failure itself, usually on its first database read.                                                                | Read `error` on the `worker.failed` lines that name it. The other workers are unaffected, and it recovers by itself once the cause is gone.                                                                   |
| No `tick.summary` for several intervals                                                                     | Process dead, or a worker is blocked on a hung HTTP call.                                                                                                         | Check liveness, then restart — the loop has no per-call timeout.                                                                                                                                              |

---

## 7. Restart and backfill

**Safe restart.** `SIGTERM`/`SIGINT` are handled: the current tick finishes, the loop
exits within ~250 ms of the sleep chunk, Prisma disconnects, exit code 0. Nothing is
buffered in memory, so a hard kill is also safe — every write is an idempotent upsert and
the worst case is re-reading one event window.

```bash
kill -TERM <pid>            # or docker stop / systemctl restart
```

**Backfill attestations** — re-read a wider slice of the registry's event stream:

```sql
DELETE FROM "IndexerCursor" WHERE id = 'attestation';
```

then restart with a larger window, e.g. `INDEXER_EVENT_WINDOW_LEDGERS=86400` (~5 days).

**This only works against an archive/full RPC node** (`INDEXER_RPC_URL`) that actually
retains that history. Against the public testnet endpoint it does not degrade gracefully —
`getEvents` returns a normal, error-free `events: []` once `startLedger` is more than
~10,700 ledgers (~15h) behind the tip (see §Cold start), so a large window against the
public RPC looks like it worked and silently skips the backfill entirely, then advances the
cursor past the gap anyway. Point `INDEXER_RPC_URL` at an archival provider before raising
this past the ~8000 default. Re-applying already-seen events is harmless. A busy backfill
needs no stepping by hand: the worker pages through the window, up to ten pages (2,000
events) a tick, until it has caught up.

Note that deleting the cursor is only needed to recover handles the database has **never
seen**. For everything else — a worker that was simply down too long — the automatic
reconcile sweep (see §Cold start) already rebuilds the bindings from contract state on the
next tick, and its `count()` cross-check tells you whether an archival backfill is worth
the trouble.

### Backfill verifier attestations

Use `backfill:attestations` after a fresh database deploy, when the `verification` worker fell outside RPC event retention (`verification.gap`), or to reconcile records that were revoked or evicted from the contract index:

```bash
pnpm --filter @signet/indexer backfill:attestations --from-state --hashes-from-db
pnpm --filter @signet/indexer backfill:attestations --from-state --hashes-file hashes.txt
pnpm --filter @signet/indexer backfill:attestations --from-state --hash <wasm_hash>
pnpm --filter @signet/indexer backfill:attestations --from-ledger <N>
```

- **`--from-state`**: upserts every verifier via `list_verifiers` and pages `list(wasm_hash, start, limit)` directly from the attestation registry. Missing records are inserted with id `state:{wasmHash}:{verifier}:{method}:{ledger}` and `txHash: null` (contract state holds no transaction hash, so the read API serves `attestations[].tx: null` for `state:` rows until an archival `--from-ledger` replay or newer event provides one). Existing event-sourced rows at the same `(verifier, method, ledger)` are left untouched; current rows no longer present in `list` are marked with `revokedAt` and logged as `reconcile.removed`. Combine with `--hashes-from-db`, `--hashes-file <path>`, or `--hash <hex>`.
- **`--from-ledger N`**: checks RPC `getHealth().oldestLedger` before replaying `getEvents` through the verification worker's event decoder (`decodeVerificationEvent` / `applyVerificationEvent`). If `N` is older than the RPC's retained window, exits `1` naming both ledger numbers and advising pointing `INDEXER_RPC_URL` at an archival provider.

**Backfill operations** — make the operations worker read a wallet's history again, for
example after raising `INDEXER_OPERATIONS_RETENTION_DAYS`:

```sql
-- carry each walk on from where it stopped, down to the new cutoff
UPDATE "Wallet" SET "operationsBackfilledAt" = NULL;

-- or start every walk again from the newest operation
UPDATE "Wallet" SET "operationsCursor" = NULL, "operationsBackfilledAt" = NULL;
```

No restart is needed, because wallets are read fresh on every tick. The walk then runs at
10 pages per wallet per tick until it has finished again. Reading an operation twice is
harmless: every write is an upsert on the Horizon operation id.

**Backfill deployments** — make the deployment worker walk a wallet's history again,
for example after fixing contract discovery function matching (#959) or when older
deployments need to be re-discovered:

```sql
-- Reset deployment cursors and watermarks so existing wallets re-walk once
UPDATE "Wallet" SET "deploymentCursor" = NULL, "deploymentBackfilledAt" = NULL, "deploymentWatermark" = NULL;
```

Like operations backfills, no restart is needed as wallets are scanned fresh each tick.
Discovered contracts are written as idempotent upserts on `deployTxHash`, so re-scanning
is safe.

**Full rebuild** (local only):

```bash
docker compose -f infra/docker/docker-compose.yml down -v   # drops the volume
pnpm db:up && pnpm db:migrate
pnpm indexer:dev                                            # indexes from scratch
```

**Rotating endpoints or the registry id** requires a restart — config is read once at
startup. Changing `INDEXER_REGISTRY_CONTRACT_ID` to a _different_ contract without
resetting the `attestation` cursor will start the new contract's stream at the old
contract's ledger position; reset the cursor at the same time.

---

## 8. Tests

```bash
pnpm --filter @signet/indexer test               # worker and module unit tests
pnpm --filter @signet/indexer typecheck          # TypeScript compile check
INDEXER_TEST_DATABASE_URL=postgresql://… pnpm --filter @signet/indexer test:integration
```

The test suites include:

- **Unit tests**: Fast tests with injected, mocked stores covering all 8 workers (`attestation`, `verification`, `deployment`, `activity`, `operations`, `invocations`, `executable-refresh`, `prune`), plus `config`, `retry`, `network-guard`, and `tick` loop logic. No external network or live database is required.
- **Integration tests**: End-to-end worker execution tests (in `src/integration/`) using a real PostgreSQL database (Prisma client) to verify database constraints, upsert mechanics, JSON column behaviors (`Prisma.DbNull`), and cross-table interactions across workers. They run only when `INDEXER_TEST_DATABASE_URL` is set (CI sets it in the Postgres e2e job), and they empty the indexer tables before each case and at the end, so point them at a throwaway database.
