# `/api/v1` design principles

This is the contract every `/api/v1` endpoint is written against. It is written
before any endpoint exists so that each later issue makes the same choices — what
an error looks like, how paging works, what a cache may keep, which changes are
breaking — and so reviewers have one document to hold a PR to.

`/api/v1` is Signet's **public, read-only** API. It is not the app's own
plumbing: tRPC and `/api/cli/*` stay as they are and are **not** a public
contract (see [What is not part of v1](#what-is-not-part-of-v1)).

Terms: "must" and "must not" are requirements a PR is reviewed against; "should"
is the default a PR may depart from with a stated reason.

## Versioning

- The **major version is in the path**: `/api/v1/…`. There is no version header
  and no version query parameter.
- Within v1 **only additive changes** are allowed:
  - new endpoints;
  - new **optional** response fields;
  - new values of an enum that is documented as **open** (clients must treat an
    unknown value as "other", never as an error). An enum documented as closed
    (for example the error codes below) gains a value only in a new major version.
- These need `/api/v2`, never a quiet edit to v1:
  - removing or renaming a field;
  - changing a field's type or the meaning of its value;
  - making an optional field required, or an optional parameter required;
  - tightening a limit below what the docs promise.
- **Deprecation** is announced with the `Deprecation` response header (the date
  the endpoint or field was deprecated) and `Sunset` (the date it stops
  working), with **at least 6 months** between the two. A deprecated thing keeps
  working, unchanged, until its sunset date.

## Envelope

A success is:

```json
{ "data": {}, "meta": {} }
```

`data` is always present. `meta` is present only when it has something to say
(pagination, completeness, source — see below); its absence means "nothing to
report", never "unknown".

An error is:

```json
{ "error": { "code": "not_found", "message": "No profile for handle 'nobody'.", "details": {} } }
```

`code` and `message` are always present; `details` is optional and only ever
carries structured, non-secret context. A response has **either** `data` **or**
`error`, never both. `message` is for a developer reading a log, not for
end-user display, and is not a stable string — clients branch on `code`.

The error codes are a **closed** list. Each maps to exactly one HTTP status:

| `code`         | HTTP status | Meaning                                                                            | Retry?              |
| -------------- | ----------- | ---------------------------------------------------------------------------------- | ------------------- |
| `bad_request`  | 400         | The request is malformed or a parameter is invalid                                 | No                  |
| `unauthorized` | 401         | An invalid, malformed, or revoked API key was supplied in the Authorization header | No                  |
| `not_found`    | 404         | The resource does not exist (or, for handles, is not currently bound)              | No                  |
| `rate_limited` | 429         | The caller is over budget; see [Rate limits](#rate-limits)                         | After `Retry-After` |
| `unavailable`  | 503         | A dependency (database, chain RPC, Horizon) could not answer; the API itself is up | Yes, with backoff   |
| `internal`     | 500         | A bug in Signet. The response carries no internals                                 | Maybe               |

Worked example of each:

```http
HTTP/1.1 400 Bad Request
{ "error": { "code": "bad_request", "message": "limit must be between 1 and 100.", "details": { "parameter": "limit", "max": 100 } } }
```

```http
HTTP/1.1 401 Unauthorized
{ "error": { "code": "unauthorized", "message": "Invalid or revoked API key." } }
```

```http
HTTP/1.1 404 Not Found
{ "error": { "code": "not_found", "message": "No profile for handle 'nobody'." } }
```

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 37
{ "error": { "code": "rate_limited", "message": "Too many requests. Retry in 37 seconds.", "details": { "retryAfter": 37 } } }
```

```http
HTTP/1.1 503 Service Unavailable
Retry-After: 5
{ "error": { "code": "unavailable", "message": "The indexer database could not be reached.", "details": { "dependency": "database" } } }
```

```http
HTTP/1.1 500 Internal Server Error
{ "error": { "code": "internal", "message": "Something went wrong. Try again later." } }
```

A stack trace, SQL, a connection string or an RPC URL must never appear in
`message` or `details`.

## JSON rules

- **camelCase** for every key.
- **Timestamps** are ISO-8601 in UTC with a `Z` suffix and millisecond
  precision, e.g. `2026-09-30T14:03:22.000Z`. Never epoch numbers, never local
  offsets.
- **Addresses** (accounts and contracts) are StrKey strings (`G…`, `C…`), exactly
  as Stellar prints them.
- **Absent values are explicit `null`**, not a missing key. A client can rely on
  every documented key being present. (This is why adding an optional field is
  additive: old clients ignore it; a field that is sometimes missing is a
  different shape every time.)
- **Network is a name**: every response whose answer depends on a deployment
  carries `network` as `"testnet"` or `"mainnet"`, never a passphrase. Passphrases
  are for signing, and are not part of this read API.
- **Amounts** are strings in Stellar's own precision, never floats.
- Unknown request parameters are **ignored**, not rejected, so a new optional
  parameter is additive.

## Pagination

Lists page with an **opaque `cursor`** plus a `limit`:

- `limit` defaults to **25** and is at most **100**; a larger value is a
  `bad_request`, not silently clamped.
- `cursor` is an opaque string the server handed out; clients must not parse or
  construct one. Its format may change without notice.
- The next page is `meta.nextCursor`, which is `null` on the last page.

```http
GET /api/v1/profiles/ada/operations?limit=2
```

```json
{
  "data": [
    {
      "id": "1884231",
      "type": "invoke_host_function",
      "function": "transfer",
      "contract": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM66",
      "sourceAccount": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      "createdAt": "2026-09-30T14:03:22.000Z",
      "txHash": "5c1f0e6d9b3a2f8c4d7e1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d",
      "successful": true
    },
    {
      "id": "1884194",
      "type": "invoke_host_function",
      "function": "mint",
      "contract": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM66",
      "sourceAccount": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      "createdAt": "2026-09-29T08:41:10.000Z",
      "txHash": "9a0701b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e",
      "successful": true
    }
  ],
  "meta": {
    "nextCursor": "AXsib2Zmc2V0IjoyfQ",
    "total": 3,
    "truncated": false,
    "cap": null,
    "source": "database"
  }
}
```

Following the cursor:

```http
GET /api/v1/profiles/ada/operations?limit=2&cursor=AXsib2Zmc2V0IjoyfQ
```

```json
{
  "data": [
    {
      "id": "1884001",
      "type": "invoke_host_function",
      "function": "transfer",
      "contract": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM66",
      "sourceAccount": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      "createdAt": "2026-09-27T19:55:03.000Z",
      "txHash": "e2d40a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e",
      "successful": true
    }
  ],
  "meta": {
    "nextCursor": null,
    "total": 3,
    "truncated": false,
    "cap": null,
    "source": "database"
  }
}
```

### Bounded reads

Some reads are bounded by the layer underneath them: the indexer query takes the
newest N rows per wallet, and Horizon paging stops at its own cap. Where that is
true, `meta` carries `truncated` and `cap` with **the same meaning as
`OperationsResult` in `apps/web/lib/profiles.ts`**:

- `truncated: true` means a cap cut the record short — the list is a partial
  history and a count derived from it is a floor ("at least N"), never a total;
- `cap` is the cap that produced the truncation, or `null` when nothing was
  capped.

Paging never lifts a cap: the cursor walks the bounded window, and
`nextCursor: null` with `truncated: true` means "this is all the window holds",
not "this is everything that exists".

### Operations and pagination

`GET /api/v1/profiles/{handle}/operations` provides cursor-based pagination over a profile's operations:

- `data`: `[{ id, type, function, contract, sourceAccount, createdAt, txHash, successful }]`.
- `asset_balance_changes` is dropped from v1: it is an internal Horizon representation rather than part of the stable Signet contract.
- The database cursor is a keyset over `createdAt` and `id` (the tiebreak), so an operation indexed while a client pages never shifts or repeats a page. Version-1 `{ offset }` cursors remain accepted for backward compatibility until the next minor release.
- When the database answered, `meta.total` is an exact count integer.
- On the Horizon fallback, `meta.total` is `null` (never a lower bound presented as an exact total), and the cursor never promises pages beyond the cap.
- Malformed cursors or cursors of the wrong shape return `400 bad_request` with `details.parameter: "cursor"`.

### The handle directory

`GET /api/v1/profiles` (#969) lists the handles this deployment can serve, so a
client does not have to know a handle before it can ask about one:

- `data`: `[{ handle, primaryWallet, joinedAt }]`, sorted by `handle`.
  `primaryWallet` is null for a profile that has wallets but no primary, and
  `joinedAt` is null on the chain fallback, which does not know it.
- Only a handle with a wallet bound to it is listed. A profile whose wallets
  were all released keeps its row in the database and is left out here.
- The cursor is a keyset on `handle`, so a handle claimed while a client pages
  never shifts or repeats a page. `limit` defaults to 25 and is at most 100.
- `meta.source` is `database`, with an exact `meta.total`. With no database it
  is `chain`: the registry's event stream, which reaches back only as far as
  the RPC keeps events, so `truncated` is true and `total` is null.
- A deployment that can ask neither cannot enumerate handles. It answers
  `data: []` with `meta.source: "none"` and `truncated: true`, never a list
  that reads as "no handles".
- `Cache-Control` is the profile class (see [Caching](#caching)), or `no-store`
  when a fallback layer, or none, answered.

### Contracts a handle deployed

`GET /api/v1/profiles/{handle}/contracts` (#631) lists the contracts any of the
handle's wallets deployed on this deployment's network, with the attribution
the profile page uses, so the two never disagree:

- `data`: `[{ address, deployer, deployedAt, deployTxHash, network, wasmHash, contractType }]`,
  newest deploy first; `wasmHash` and `contractType` (`wasm` or
  `stellar_asset`) are null until the indexer has checked them.
- The cursor is a keyset over `deployedAt` and `address` (the tiebreak), so a
  contract deployed while a client pages never shifts or repeats a page.
- `meta.source` is `database`, or `horizon` when there is no indexer and the
  bound wallet's history was walked (capped: `truncated` and `cap` say so, and
  `total` is then null).
- A deployment that can ask neither cannot enumerate contracts. It answers
  `data: []` with `meta.source: "none"` and `truncated: true`, never a list
  that reads as "no contracts".

### Did a handle deploy this contract?

`GET /api/v1/profiles/{handle}/contracts/{address}` (#632) answers yes (200) or
no (404), by the same rule as the contract page `/p/{handle}/contract/{address}`:

- `data`: `{ address, handle, deployer, deployedAt, network, wasmHash, attribution: { method, wallet } }`.
  `method` is `indexer` when the database answered, or `deployer-check` when
  there is no database and the handle's wallets' Horizon history was walked for
  the deploy (`wasmHash` is then null). `wallet` is the handle's wallet that
  matched.
- A contract another handle deployed and a contract that does not exist get the
  same 404, byte for byte, whatever the handle: the endpoint cannot be used to
  learn who deployed what by trying handles.
- An address that is not a valid `C…` contract ID is a 400; a lookup neither
  layer could answer is a 503.
- `Cache-Control: public, s-maxage=300` on a 200.

### Contract invocations

`GET /api/v1/profiles/{handle}/contracts/{address}/invocations` (#970) lists
recorded invocations of a contract deployed by a handle:

- Enforces the same attribution rule: an unattributed contract returns the same 404
  as the contract endpoint.
- `data`: `[{ txHash, ledger, createdAt, sourceAccount, function, successful }]`,
  ordered newest first.
- Keyset cursor pagination over `(createdAt, id)` tiebreak.
- `?mine=true` filters invocations called from the handle's own linked wallets.
- `meta`: `{ nextCursor, total, source, countedSince, totalIsFloor }` reflecting
  the latest contract snapshot.
- Without a database: `data: []` with `meta.source: "none"`.
- `Cache-Control: public, s-maxage=30, stale-while-revalidate=60`.

### Contract WASM upgrade history

`GET /api/v1/profiles/{handle}/contracts/{address}/versions` (#970) returns the
WASM upgrade history of a contract deployed by a handle:

- Enforces the same attribution rule and 404 on unattributed contracts.
- `data`: `[{ wasmHash, observedAt, observedLedger }]`, ordered newest first.
- `meta`: `{ source, detectionStartsAt, windowSentence, headerNote }`, derived via
  `describeUpgrades`.
- Without a database: `data: []` with `meta.source: "none"`.
- `Cache-Control: public, s-maxage=60, stale-while-revalidate=300`.

### Which handle is a wallet linked to?

`GET /api/v1/lookup/{address}` (#645) is the reverse of resolve: which handle,
if any, is this `G…` wallet attributed to on this deployment?

- `data`: `{ address, handle, source, isPrimary, network }`. `source` is how the
  wallet was linked (`onchain`, `cli`, `curated`; see below) and `isPrimary`
  whether it is the handle's on-chain bound wallet.
- The deployment's `Wallet` record answers first, whatever its source, so a
  wallet linked from the terminal is found, not only the on-chain primary
  binding (`meta.source: "database"`). Without one, the Identity Registry's
  `lookup` answers (`meta.source: "chain"`); a hit there is the primary wallet.
- An address linked to nothing is a **200 with `handle: null`** (and `source:
null`), not a 404. The address is valid and the lookup succeeded; the answer
  is that it is not linked. A 404 would read as "no such address", or be
  confused with a route the deployment does not have.
- That answer is only given when a layer could give it: with no `Wallet` row and
  a registry that could not be read, the answer is a 503, never a `null` that
  reads as "not linked".
- A `C…` contract ID is a 400 pointing to the contract endpoints.

It replaces `GET /api/cli/whoami`, which older CLIs still call; that route now
answers with a `Deprecation` header naming this one.

### Who verified this code?

`GET /api/v1/verify/{wasmHash}` returns the signed verification records and upgrade checks for one WASM hash. Only signed records decide `status` (`verified`, `mismatched` or `unverified`), and a signed mismatch wins over a verified. `unverifiedReasons` says why when it is not verified. Until a verification source is configured the answer is `unverified` with `registry_not_configured`. When the on-chain source cannot be read, the response is a 503. The response is not cached.

### What has a verifier signed?

`GET /api/v1/verifiers/{handle}/attestations` (#1222) lists everything one verifier has signed,
newest first, so a reader can weigh the signer and not only the signature:

- One row per signed verdict. A verdict the verifier replaced has `supersededAt`, and one it withdrew
  has `revokedAt` and `revokeTx`. A row is current while both dates are null.
- `tx` is the transaction that carries the signature. It is null for a record read back from contract
  state.
- `meta.verifier` is `{ address, handle, registeredLedger, suspended }`, read from the registry and
  cached for 5 minutes. A suspended verifier keeps its rows here, although the contract's own `get`
  leaves them out.
- The cursor is a keyset over `createdAt` and `id`. `limit` defaults to 25 and is at most 100.
- A handle that is not a registered verifier is a `404` with `details.reason: "not_a_verifier"`.
- Without a database, or when a registry cannot be read, it is a `503`, never an empty list.

### Badge

`GET /api/v1/badge/{handle}.svg` (#656) is a "Verified by Signet" badge for a README or
portfolio. Link it to the profile:

```markdown
[![Verified by Signet](https://signet.example/api/v1/badge/alice.svg)](https://signet.example/p/alice)
```

```html
<a href="https://signet.example/p/alice"
  ><img src="https://signet.example/api/v1/badge/alice.svg" alt="Verified by Signet: @alice"
/></a>
```

It has four states, named in the `X-Signet-Badge-State` header:

| State                          | Shows                            | When                                                                                                                       |
| ------------------------------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `verified`                     | `@alice · 3 contracts`           | The handle is bound on this deployment. `N+` when the count is a lower bound; no count when no layer could list contracts. |
| `verified` with `?contract=C…` | `@alice · deployed CAMY…EUXZ`    | The contract's attribution check (the rule of the contract endpoint above) passed.                                         |
| `not-verified`                 | `@alice · contract not verified` | The handle is bound, but did not deploy `?contract=`, or it is not a contract ID.                                          |
| `not-found`                    | `not on Signet`                  | The registry answered that the handle is not bound. An invalid handle is never echoed.                                     |
| `unavailable`                  | `status unavailable`, grey       | Signet could not check. Never a verdict either way.                                                                        |

Every badge also names the deployment's network in its own segment, striped on a test
network, so a testnet badge cannot pass for a mainnet one.

**What it asserts.** A verified badge means the handle is bound in this deployment's
Identity Registry, on the network it shows, and (with `?contract=`) that one of the
handle's wallets deployed that contract. It does not vouch for the contract's quality,
safety or audit status, or for who the person behind the handle is.

- Always `200 image/svg+xml`, so an `<img>` never breaks, even over the rate limit (which
  renders `unavailable`).
- `?style=flat` (the default) colours the message by state; `?style=plain` is one colour
  family, the state carried by the words.
- The SVG is self-contained: no fonts, images or scripts are fetched, every string is
  escaped, and it has a `<title>`.
- `Cache-Control: public, max-age=300` with a weak `ETag`; `unavailable` is `no-store`.

#### Contract badge

`GET /api/v1/badge/contract/{address}.svg` (#1184) says how a contract's live code was checked
against its source. It reads the WASM hash the contract runs now, then the signed attestations
for that hash (the answer of `/verify/{wasmHash}`):

```markdown
[![Signet source check](https://signet.example/api/v1/badge/contract/CAMY….svg)](https://signet.example/verify/CAMY…)
```

| State              | Shows                             | When                                                                                                                     |
| ------------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `source-rebuilt`   | `rebuilt from source · 2 signers` | A signed SEP-58 rebuild matched the live code.                                                                           |
| `build-attested`   | `GitHub build attested`           | A signed SEP-55 check matched the live code to a GitHub build.                                                           |
| `source-submitted` | `source submitted · 1 signer`     | Source submitted separately was rebuilt, matched and signed.                                                             |
| `mismatch`         | `code does not match source`      | Any signed check found a mismatch, whatever the others found.                                                            |
| `unverified`       | `not verified`                    | No signed match or mismatch, no such contract, a Stellar asset contract, or an invalid contract ID.                      |
| `unavailable`      | `status unavailable`, grey        | The contract or the attestation registry could not be read, none is configured, or `?network=` is not this deployment's. |

Apart from `mismatch`, the strongest method wins, in the order of the table. Signers are the
distinct verifiers whose signed result matched by that method. Unsigned reports never change the
badge. Matching source shows where the code came from, not that it is safe.

The rules above for `?style=`, the network segment, caching and the rate limit apply here too.
`?network=` names the network the contract is on. A deployment reads one network, so any other
value is `unavailable`, never a verdict from the wrong network.

## Completeness

`meta.source` says which layer answered, on every read whose answer depends on
it: one of `database` (the indexer), `horizon`, or `chain` (Soroban RPC / the
registry contract). The layers do not have the same reach or freshness, so a
client that cares about completeness must be able to tell. `source` is an **open**
enum: a new layer may be added, so an unknown value means "some other layer".

A read that has no such dependency (a static spec addressed by WASM hash) omits
`source`.

### Wallet provenance sources

Endpoints returning wallet records (`GET /api/v1/profiles/{handle}/wallets`) identify how each wallet link was proven via the `source` field:

- `onchain`: The registry's claim. Proven directly on-chain via Identity Registry contract state.
- `cli`: Browser consent plus key signature, recorded off-chain by this deployment.
- `curated`: Legacy seed records from Phase 1.
- `unknown`: An unrecognised provenance value read from storage, logged and surfaced without misattribution.

These represent different strengths of proof: an `onchain` claim is attested by the ledger itself, whereas `cli` is an off-chain cryptographic signature verified and stored by this deployment.

## CORS

- `Access-Control-Allow-Origin: *` on `GET`, `HEAD` and `OPTIONS` only.
- **No credentials**: `Access-Control-Allow-Credentials` is never sent, and v1
  reads nothing from cookies or `Authorization` for data access, so a wildcard
  origin exposes nothing an unauthenticated `curl` could not fetch.
- v1 has **no mutating endpoints**. A `POST`, `PUT`, `PATCH` or `DELETE` to
  `/api/v1` is answered `405` (envelope error `bad_request`) with an `Allow`
  header, and gets no CORS grant.
- `OPTIONS` answers `204` with `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`
  and a `Access-Control-Max-Age` of one day.

## Caching

Every response sets `Cache-Control` explicitly; nothing relies on a heuristic.
The class of endpoint decides the policy:

| Class                                                              | `Cache-Control`                                 | Why                                                                   |
| ------------------------------------------------------------------ | ----------------------------------------------- | --------------------------------------------------------------------- |
| Immutable content addressed by hash (a contract spec by WASM hash) | `public, max-age=31536000, immutable`           | The address is the content; it can never change                       |
| Profile and activity data                                          | `public, max-age=30, stale-while-revalidate=60` | Short-lived: fresh enough for a profile page, cheap for a busy handle |
| Health and status                                                  | `no-store`                                      | A cached "ok" is a lie                                                |
| Errors                                                             | `no-store`                                      | A transient `503` must not stick                                      |

Beyond that:

- Cacheable responses carry a **weak `ETag`** (`W/"…"`) and honour
  `If-None-Match` with `304`. Weak, because the body may be re-serialised by an
  intermediary without changing meaning.
- `Vary` lists every request header that can change the body. v1 has none that
  do today, so the header is `Vary: Accept-Encoding` only; adding a
  representation-changing header means adding it to `Vary` in the same PR.
- A response whose answer came from a degraded layer (`meta.source` is not the
  preferred one because the preferred one failed) is served `no-store`, so a
  fallback is never pinned in a cache.

## Rate limits

- **Anonymous** callers get a per-IP budget. The budget is per endpoint class,
  documented next to the endpoint, and never lower than what the docs promise
  (see [Versioning](#versioning)).
- An optional **API key tier** (#651) raises the budget for a caller who
  identifies themselves. The key is a rate-limit identity, not a permission: it
  unlocks no data an anonymous caller cannot read.
- Every response carries `RateLimit-Limit`, `RateLimit-Remaining` and
  `RateLimit-Reset` (seconds until the window resets), so a client can pace
  itself before it is refused.
- A refusal is `429` with the `rate_limited` error above and a `Retry-After`
  header in seconds.

```http
HTTP/1.1 200 OK
RateLimit-Limit: 60
RateLimit-Remaining: 41
RateLimit-Reset: 23
```

## Verification endpoints

A verification result shows where a contract's bytecode came from, **not** that the code
is safe, audited, or approved. Only **signed** on-chain attestations decide `status`;
unsigned third-party reports are labelled separately (`signed: false`) and never
override signed results. The `/docs/api#verification` section renders the complete
tables of `unverifiedReasons` and evidence `flags` directly from code.

### Who built this contract? Planned: `GET /api/v1/contracts/{address}/provenance`

Returns the contract's deployer, bound handle (if any), current WASM hash, and
verification summary. When a contract is read on a different network than the identity
registry, `bindingNetwork` identifies the network where the handle binding lives (`#1176`).

- **Not a verdict:** knowing who deployed a contract and whether its source matched proves provenance only, not safety or endorsement.
- **Status codes:** `200`, `400` (malformed contract ID), `404` (contract not found), `503` (upstream unavailable).

```json
{
  "data": {
    "address": "CAMYYJCHOQZSTF2KF6WY4UMFXS75VI46NEGKWE6XHWFULYD46BE5EUXZ",
    "network": "mainnet",
    "bindingNetwork": "testnet",
    "deployer": {
      "wallet": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      "handle": "alice",
      "txHash": "7a3b...9c1d",
      "deployedAt": "2026-09-20T12:00:00.000Z"
    },
    "wasmHash": "b2a1f39f0e8f1c5bd3a2e6c1d0f4b7a8c9e2d1f0a3b4c5d6e7f8091a2b3c4d5e",
    "upgradedSinceIndexed": false
  }
}
```

### Is this WASM verified? (`GET /api/v1/verify/{wasmHash}`)

Returns signed attestations, separate `upgradeChecks[]`, `queriedVerifiers`,
`failedVerifiers`, and machine-readable `unverifiedReasons[]` for a 64-hex WASM hash.
The `registry` object identifies which network holds the attestation registry (which can
differ from the network where the contract is deployed).

- **Not a verdict:** a `verified` status means at least one registered verifier signed a matching check and none signed a mismatch; it is not an audit or approval. Unsigned reports (`signed: false`) never set `status`.
- **Status codes:** `200` (including valid hashes with no attestations: `status: "unverified"`, `unverifiedReasons: ["no_attestations"]`), `400` (invalid `wasmHash`), `429` (rate limited), `503` (on-chain source unavailable, even when unsigned reports respond).
- **Caching:** `Cache-Control: no-store`.

```json
{
  "data": {
    "wasmHash": "b2a1f39f0e8f1c5bd3a2e6c1d0f4b7a8c9e2d1f0a3b4c5d6e7f8091a2b3c4d5e",
    "schemaVersion": "1.0",
    "updatedAt": "2026-12-23T12:00:00.000Z",
    "registry": {
      "contractId": "CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN",
      "network": "testnet"
    },
    "status": "verified",
    "attestations": [
      {
        "verifier": {
          "name": "signet",
          "url": null,
          "handle": "signet",
          "address": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"
        },
        "status": "verified",
        "sourceRepo": "https://github.com/acme/token",
        "sourceRev": null,
        "buildImage": "docker.io/stellar/stellar-cli@sha256:aaaa...",
        "processedAt": "2026-12-23T12:00:00.000Z",
        "rebuiltHash": null,
        "signed": true,
        "method": "Sep58Rebuild",
        "result": "Verified",
        "reason": null,
        "sourceUri": "github:acme/token",
        "sourceSha256": null,
        "bundleHash": null,
        "ledger": 120000,
        "tx": "9f3a...56df"
      }
    ],
    "upgradeChecks": [],
    "queriedVerifiers": [
      { "id": "GA5Z...", "name": "signet", "kind": "onchain", "handle": "signet" }
    ],
    "failedVerifiers": [],
    "unverifiedReasons": []
  }
}
```

### Grant evidence (`GET /api/v1/evidence`)

Returns factual deployment attribution, verification summary, 30-day activity counts,
and plain-language `flags[]` for 1 to 20 deduplicated contract IDs (`?handle={handle}&contracts={id1,id2,...}`).
When a contract is read on a different network than the identity registry, handle
bindings remain scoped to the deployment's `bindingNetwork` (`#1176`).

- **Not a verdict:** carries no `score`, `rank`, `approved`, or `passed` field. Every row reports objective facts for a reviewer to weigh.
- **Status codes:** `200`, `400` (missing/bad `handle`, bad contract ID, or more than 20 contracts), `404` (unbound handle), `429` (rate limited), `503` (handle lookup unavailable). A single failing contract degrades that entry to `deployedByApplicant: "unknown"` instead of failing the whole request.
- **Caching:** `Cache-Control: no-store`.

```json
{
  "data": {
    "handle": "alice",
    "network": "testnet",
    "generatedAt": "2026-12-23T12:00:00.000Z",
    "wallets": [
      { "address": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", "source": "onchain" }
    ],
    "contracts": [
      {
        "address": "CAMYYJCHOQZSTF2KF6WY4UMFXS75VI46NEGKWE6XHWFULYD46BE5EUXZ",
        "deployedByApplicant": "yes",
        "attribution": {
          "wallet": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
          "method": "indexer"
        },
        "deployer": {
          "address": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
          "factoryCreated": false
        },
        "verification": { "status": "verified", "signedCount": 1 },
        "activity": {
          "invocations30d": 42,
          "distinctCallers30d": 7,
          "lastActivity": "2026-12-22T00:00:00.000Z",
          "countedSince": "2026-11-20T00:00:00.000Z",
          "totalIsFloor": false,
          "source": "db"
        },
        "flags": ["testnet_only"]
      }
    ]
  }
}
```

## What is not part of v1

- **tRPC and `/api/cli/*`** stay for the app's own UI and for the CLI. They are
  free to change with the code that calls them and are **not** a public contract
  (#650). Nothing in this document applies to them, and a third party must not
  build on them.
- **The reputation heuristic** is intentionally **not** in v1 (see #628). A score
  is an opinion that will be revised; freezing one behind an additive-only
  contract would either freeze a bad heuristic or break the contract. v1 exposes
  the facts a heuristic would be computed from, not the verdict.
- **Scores on `/api/v1/evidence`.** Grant evidence reports verifiable facts and
  flags per contract, never a composite score, rank, or approval verdict.
- **Draft #1945 compatibility.** `GET /api/contract-verification/wasms/{wasm_hash}.json`
  answers in the shape of the draft Contract Verification Registry API
  ([stellar-protocol#1944](https://github.com/stellar/stellar-protocol/pull/1944)),
  so a client of that draft can read Signet's signers unchanged. It follows the
  draft rather than the rules in this document, and changes when the draft does.
  - Only signed records are served. A hash nobody signed for is a 404 with no body.
  - The hash must be lowercase, and a bad one gets the draft's 400 body.
  - `out_of_band: true` marks a result that is not a SEP-58 rebuild.
  - A signed mismatch without a rebuilt hash is served as `unverified`, because
    the draft requires that hash on a mismatch. `/api/v1/verify/{wasmHash}` keeps
    it as `mismatched`.

- **Writes.** v1 has no mutating endpoints; claiming and linking happen through
  the web app and the CLI.
