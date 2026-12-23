import { registerVerifier, requireEligibility } from './chain/register.js';
import { loadConfig } from './config.js';
import { logger, setLogLevel } from './logger.js';

/**
 * The verifier's entry point. For now it loads and checks the configuration,
 * says how it would run, and exits; #1147 adds the work loop.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  if (process.argv[2] === 'register') {
    await registerVerifier(config);
    return;
  }

  logger.info(
    {
      publicKey: config.publicKey ?? '(unset)',
      handle: config.handle || '(unset)',
      sourceNetwork: config.sourceNetwork,
      registryNetwork: config.registryNetwork,
      registry: config.attestationRegistryId || '(unset)',
      dryRun: config.dryRun,
    },
    'verifier.starting',
  );

  await requireEligibility(config);
}

main().catch((err: unknown) => {
  // Config errors are written to name the variable and never its secret value.
  const message = err instanceof Error ? err.message.replace(/^\[verifier\] /, '') : String(err);
  console.error(`[verifier] fatal: ${message}`);
  process.exit(1);
});
