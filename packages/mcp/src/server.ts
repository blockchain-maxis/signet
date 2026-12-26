import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { readBundle } from './bundle.ts';
import { buildUpgrade, describeUpgrade, upgradeShape } from './check-upgrade.ts';
import { BundleRefused, loadBundle } from './load-bundle.ts';
import { readProvenance, readVerification, type Signet } from './reads.ts';
import { buildReport, describeReport, reportShape } from './report.ts';

export const COULD_NOT_CHECK =
  'Signet could not check this contract right now. This is not a verdict.';

export const COULD_NOT_READ =
  'Signet could not read this bundle right now. This is not a verdict on the upgrade.';

const WASM_HASH_RE = /^[0-9a-fA-F]{64}$/;

const inputShape = {
  contract: z
    .string()
    .regex(
      /^(C[A-Z2-7]{55}|[0-9a-fA-F]{64})$/,
      'must be a contract ID (C…, 56 characters) or a 64-character hex wasm hash',
    )
    .describe(
      'A Stellar contract ID (C…), or a 64-hex wasm hash to check code without a deployer.',
    ),
  network: z
    .enum(['testnet', 'mainnet'])
    .optional()
    .describe("The contract's network. Defaults to the deployment's. Not used for a wasm hash."),
};

const DESCRIPTION =
  'Who built this Stellar contract, and does its live code match published source? ' +
  'Returns the deployer and their Signet handle, and the results verifiers signed on-chain, ' +
  'kept apart from unsigned reports. Use it before paying or calling a contract. ' +
  'It reports where code came from; it does not judge what the code does. ' +
  'An error means Signet could not check, which says nothing about the contract.';

const UPGRADE_DESCRIPTION =
  'What would this proposed upgrade of a Stellar contract change? Takes a repro bundle from ' +
  '`signet sandbox export`, checks it was not edited, and returns which calls would now fail or ' +
  'return something else, and who signed an upgrade check for it on-chain. ' +
  'It reports what the bundle recorded; it does not judge the upgrade.';

/** The cause goes to the operator, on stderr: stdout is the protocol. */
function logFailure(err: unknown): void {
  console.error(`[signet-mcp] ${err instanceof Error ? `${err.name}: ${err.message}` : err}`);
}

const errorResult = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text }],
});

export function createServer(signet: Signet): McpServer {
  const server = new McpServer({ name: 'signet', version: '0.0.0' });

  server.registerTool(
    'check_contract',
    {
      title: 'Check who built a contract',
      description: DESCRIPTION,
      inputSchema: inputShape,
      outputSchema: reportShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ contract, network }, { signal }) => {
      try {
        const isHash = WASM_HASH_RE.test(contract);
        const provenance = isHash ? null : await readProvenance(signet, contract, network, signal);
        if (!isHash && !provenance) {
          return errorResult(
            `Signet found no contract with this ID on ${network ?? 'its default network'}. ` +
              'Check the ID and the network.',
          );
        }
        const wasmHash = provenance ? provenance.wasmHash : contract.toLowerCase();
        const verification = wasmHash ? await readVerification(signet, wasmHash, signal) : null;
        const report = buildReport(provenance, verification);
        return {
          structuredContent: report,
          content: [{ type: 'text', text: describeReport(report) }],
        };
      } catch (err) {
        // To the agent, every failure is the same thing: no answer.
        logFailure(err);
        return errorResult(COULD_NOT_CHECK);
      }
    },
  );

  server.registerTool(
    'check_upgrade',
    {
      title: 'Check what a contract upgrade would change',
      description: UPGRADE_DESCRIPTION,
      inputSchema: {
        bundle: z
          .string()
          .min(1)
          .describe('A repro bundle: a local file path or an https:// URL, up to 25 MB.'),
      },
      outputSchema: upgradeShape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ bundle: source }, { signal }) => {
      try {
        const bundle = readBundle(await loadBundle(source, signal));
        // What the bundle says stands on its own when Signet cannot be asked who signed it.
        const verification = await readVerification(signet, bundle.wasm.local.sha256, signal).catch(
          (err: unknown) => {
            logFailure(err);
            return null;
          },
        );
        const upgrade = buildUpgrade(bundle, verification);
        return {
          structuredContent: upgrade,
          content: [{ type: 'text', text: describeUpgrade(upgrade) }],
        };
      } catch (err) {
        if (err instanceof BundleRefused) return errorResult(err.message);
        logFailure(err);
        return errorResult(COULD_NOT_READ);
      }
    },
  );

  return server;
}
