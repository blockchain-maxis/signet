import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { readProvenance, readVerification, type Signet } from './reads.ts';
import { buildReport, describeReport, reportShape } from './report.ts';

export const COULD_NOT_CHECK =
  'Signet could not check this contract right now. This is not a verdict.';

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
        // The cause goes to the operator (stdout is the protocol). To the agent,
        // every failure is the same thing: no answer.
        console.error(`[signet-mcp] ${err instanceof Error ? `${err.name}: ${err.message}` : err}`);
        return errorResult(COULD_NOT_CHECK);
      }
    },
  );

  return server;
}
