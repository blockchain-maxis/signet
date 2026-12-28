import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { MOCK_REGISTRY_ID, mockRpcUrl } from './e2e/fixtures/docs-failures';
import { MOCK_ATTESTATION_REGISTRY_ID } from './e2e/fixtures/verdict';

/**
 * E2E config. Excluded from `tsc`/`pnpm test` so the gates don't require
 * Playwright to be installed. To enable:
 *
 *   pnpm add -D @playwright/test
 *   pnpm exec playwright install --with-deps chromium
 *   pnpm --filter @signet/web test:e2e
 *
 * `webServer` boots the production build and runs the specs against it.
 */
const PORT = Number(process.env.E2E_PORT ?? 3100);
const REMOTE_URL = process.env.E2E_BASE_URL?.trim();
const VERCEL_BYPASS_SECRET = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();

export default defineConfig({
  testDir: './e2e',
  // Loads the contract-page fixture when DATABASE_URL is set; no-op otherwise.
  // Skipped when running against a remote deployment (E2E_BASE_URL).
  ...(REMOTE_URL ? {} : { globalSetup: './e2e/global-setup.ts' }),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  use: {
    baseURL: REMOTE_URL || `http://localhost:${PORT}`,
    trace: 'on-first-retry',
    // Vercel Protection Bypass for Automation header:
    // https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation
    ...(REMOTE_URL && VERCEL_BYPASS_SECRET
      ? { extraHTTPHeaders: { 'x-vercel-protection-bypass': VERCEL_BYPASS_SECRET } }
      : {}),
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  ...(REMOTE_URL
    ? {}
    : {
        webServer: {
          command: `pnpm --filter @signet/web start -p ${PORT}`,
          // Must be a route that really exists: `/health` is not a route, so
          // middleware treats it as a handle and it now correctly 404s, which would
          // stall the readiness probe until the timeout.
          url: `http://localhost:${PORT}/api/health`,
          reuseExistingServer: !process.env.CI,
          timeout: 120_000,
          env: {
            // `next start` runs with NODE_ENV=production, where both auth secrets are
            // REQUIRED — without them every sign-in 503s and the auth specs cannot
            // run. These are e2e-only throwaways, committed on purpose: they gate a
            // localhost test server, never a deployment (real values come from the
            // deployment environment, which never reads this file).
            SIGNET_AUTH_SECRET: 'signet-e2e-only-session-secret',
            // Also required in production (see `lib/public-env.ts`): the startup
            // guard refuses to boot without a site origin, rather than let a
            // deployment publish localhost URLs in its sitemap and social cards.
            // Here the origin genuinely IS this loopback server, so the guard logs
            // its loopback warning and starts.
            NEXT_PUBLIC_APP_URL: `http://localhost:${PORT}`,
            SEP10_SIGNING_SECRET: 'SD2H7CMH7XEAMXE5LZGYYJB6IU3XTPPLWZESDK3HB6KSRBVLXJQUB7SO',
            // Forwarded explicitly rather than relied on: the default run is
            // hermetic (no database), and only the linked-flow spec's CI job sets
            // this. Passing it through here is what lets that job's `next start`
            // actually reach Postgres — without it the server would run dbless and
            // linking would correctly fail closed, failing the spec for the wrong
            // reason.
            // The whole suite reaches the server from one shared `unknown` IP, so the
            // per-IP contract page budget (#462) would throttle the contract-page specs.
            // The limit itself is covered by rate-limit.spec.ts and its unit test.
            SIGNET_CONTRACT_PAGE_RATE_LIMIT_PER_MIN: '100000',
            // The verdict page's budget (#1167) likewise.
            SIGNET_VERIFY_PAGE_RATE_LIMIT_PER_MIN: '100000',
            // `/upgrade/{hash}` reads its reports from here.
            SIGNET_UPGRADE_REPORTS_DIR: join(process.cwd(), 'e2e/fixtures/upgrade'),
            ...(process.env.DATABASE_URL ? { DATABASE_URL: process.env.DATABASE_URL } : {}),
            // With a database the contract pages resolve interfaces over RPC. Point
            // them at the mock `globalSetup` starts (#470) so the docs failure
            // states are deterministic and the run never touches a real network.
            // The registry id points the chain fallback at the same mock, which
            // answers only for the archived-profile fixture (#896).
            // Not set for the testnet spec, which needs the real endpoint.
            ...(process.env.DATABASE_URL && !process.env.SIGNET_TESTNET_E2E
              ? {
                  SOROBAN_RPC_URL: mockRpcUrl(),
                  REGISTRY_CONTRACT_ID: MOCK_REGISTRY_ID,
                  ATTESTATION_REGISTRY_ID: MOCK_ATTESTATION_REGISTRY_ID,
                }
              : {}),
            // Without a database there is no mock, and `/verify/{address}` reads the
            // contract from the RPC. A closed port keeps the hermetic run off the real
            // testnet, and makes "the network could not be reached" the state it is in.
            ...(!process.env.DATABASE_URL && !process.env.SIGNET_TESTNET_E2E
              ? { SOROBAN_RPC_URL: 'http://127.0.0.1:9' }
              : {}),
            // The opt-in testnet spec (e2e/testnet-claim.spec.ts) needs the server's
            // chain fallback pointed at the registry it claims on. These are
            // server-side vars read at request time, so no rebuild is needed — and
            // they are passed only when that spec is enabled, keeping the default
            // e2e run hermetic (no registry, no RPC traffic).
            ...(process.env.SIGNET_TESTNET_E2E
              ? {
                  REGISTRY_CONTRACT_ID:
                    process.env.REGISTRY_CONTRACT_ID ??
                    'CASFJHI5PQSRWS7JV25CF7FOMRKIVBP3RXRP3E2GH2CV4BCAG7FUJRCN',
                  SOROBAN_RPC_URL:
                    process.env.SOROBAN_RPC_URL ?? 'https://soroban-testnet.stellar.org',
                }
              : {}),
          },
        },
      }),
});
