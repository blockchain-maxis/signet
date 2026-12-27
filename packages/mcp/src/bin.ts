#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SignetClient } from '@signet/sdk';
import { configFromEnv } from './config.ts';
import { createServer } from './server.ts';

try {
  const server = createServer(new SignetClient(configFromEnv(process.env)));
  await server.connect(new StdioServerTransport());
} catch (err) {
  console.error(`[signet-mcp] ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
}
