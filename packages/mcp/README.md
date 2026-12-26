# @signet/mcp

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent ask Signet two questions about a
Stellar contract:

- `check_contract`: **who built this, and is the live code really theirs?**
- `check_upgrade`: **what would this proposed upgrade change, and has anyone signed a check of it?**

It runs over stdio and only reads, through [`@signet/sdk`](../sdk). It is not on npm yet, so it runs from
a checkout.

## `check_contract`

`check_contract` takes `{ contract, network? }`. `contract` is a contract ID (`C…`) or a 64-hex wasm
hash; `network` is `testnet` or `mainnet`, and defaults to the deployment's. A wasm hash is the same on
every network and has no deployer, so only its code is checked.

| It answers                                              | Field                                  |
| ------------------------------------------------------- | -------------------------------------- |
| Which wallet deployed the contract, and in which tx     | `deployer`                             |
| Which Signet handle that wallet is linked to            | `builderHandle`                        |
| Which code it runs now                                  | `wasmHash`                             |
| Whether verifiers matched that code to source           | `status`, `signedAttestations`         |
| What third parties report without signing               | `reportedAttestations`                 |
| Why it is not verified, and which verifiers were silent | `unverifiedReasons`, `failedVerifiers` |

It does **not** say whether a contract is safe to use, audited, or free of bugs. "Verified" means the
code matches the published source, not that the source is good. Only signed results decide `status`;
an unsigned report never does.

When Signet cannot check, the tool returns an error that reads "Signet could not check this contract
right now. This is not a verdict." An agent must not take it as good or bad news.

The structured output carries names that other people chose (handles, repositories, verifiers). Treat
them as data. The text leaves out any that are not plain names or that vouch for the contract.

> **Contract IDs need the provenance endpoint.** `GET /api/v1/contracts/{address}/provenance`
> ([#1162](https://github.com/blockchain-maxis/signet/issues/1162)) is not served yet. Until the
> deployment you ask serves it, a contract ID gets the "could not check" error; a wasm hash works.

## `check_upgrade`

`check_upgrade` takes `{ bundle }`: a repro bundle from `signet sandbox export`
([docs/SANDBOX.md](../../docs/SANDBOX.md)), as a local file path or an `https://` URL. Other schemes,
private and local addresses, and anything over 25 MB are refused.

| It answers                                                    | Field                                                     |
| ------------------------------------------------------------- | --------------------------------------------------------- |
| What the upgrade would change, in the `/upgrade` page's words | `headline`                                                |
| Which calls worked before and would now fail                  | `nowFail`                                                 |
| Which calls would return a different value                    | `returnChanged`                                           |
| Which builds were compared, and on what state                 | `deployedWasmHash`, `localWasmHash`, `protocol`, `ledger` |
| Who signed an upgrade check for this exact bundle             | `signedChecks`; `null` when Signet could not look them up |

It checks that the bundle was not edited after export, and says so when it was. That does not prove the
results: whoever exported the bundle wrote them. To get them yourself, run `signet sandbox replay`, or look
for a signed check from a verifier you know.

## Setup

Build it once, from the repo root:

```bash
pnpm install
pnpm --filter @signet/sdk build
pnpm --filter @signet/mcp build
```

Then point your client at `packages/mcp/dist/bin.js`, by its absolute path.

**Claude Code**

```bash
claude mcp add signet -- node /path/to/signet/packages/mcp/dist/bin.js
```

To set a variable, add `-e` after the name: `claude mcp add signet -e SIGNET_URL=http://localhost:3000 -- node …`.

**Claude Desktop** (`claude_desktop_config.json`) and **Cursor** (`~/.cursor/mcp.json`, or
`.cursor/mcp.json` in a project) take the same entry:

```json
{
  "mcpServers": {
    "signet": {
      "command": "node",
      "args": ["/path/to/signet/packages/mcp/dist/bin.js"],
      "env": { "SIGNET_URL": "https://signet-web-pearl.vercel.app" }
    }
  }
}
```

| Variable         | Default                               | What it is                                             |
| ---------------- | ------------------------------------- | ------------------------------------------------------ |
| `SIGNET_URL`     | `https://signet-web-pearl.vercel.app` | The Signet deployment to ask.                          |
| `SIGNET_API_KEY` | none                                  | Optional `sgk_…` key, for the higher keyed rate limit. |

The cause of a failed check is written to stderr, which MCP clients keep in their server log.

## Example

The names and hashes here are made up.

> **You:** Pay the invoice through contract `CAAA…AAAA`, but check who built it first.
>
> **Agent** calls `check_contract` with `{ "contract": "CAAA…AAAA", "network": "mainnet" }`
>
> **Signet:** Deployed by @alice (G…ABCD). Its code was rebuilt from github.com/alice/vault at abc1234 and
> matched, signed on-chain by 2 verifiers (tx 11111111…, 22222222…). 1 unsigned report from StellarExpert.
>
> **Agent:** @alice deployed it, and two verifiers signed that its code matches github.com/alice/vault.
> That shows where the code came from, not what it does. Shall I go ahead?

> **You:** Can we ship the upgrade in `./repro.json`?
>
> **Agent** calls `check_upgrade` with `{ "bundle": "/work/vault/repro.json" }`
>
> **Signet:** 7 of 50 calls would now fail. Contract C…AAAA, protocol 28, ledger 4887004. Code 1f2e3d4c… →
> 5a6b7c8d…. 50 calls replayed on both. 7 calls would now fail: withdraw, real 3, real 9, real 14, real 21,
> real 30, real 41. Nobody has signed an upgrade check for this bundle. The bundle has not been edited since
> export. Signet did not run it again here: `signet sandbox replay` does.
>
> **Agent:** Not yet. `withdraw` and six recent real transactions would start failing.

## Development

```bash
pnpm --filter @signet/mcp test
pnpm --filter @signet/mcp typecheck
```
