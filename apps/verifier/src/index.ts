import { registerVerifier, requireEligibility } from './chain/register.js';
import { parseCommand, type Command } from './cli-args.js';
import { loadConfig, type VerifierConfig } from './config.js';
import { logger, setLogLevel } from './logger.js';
import { printReport, runLoop, runSeeds } from './run.js';
import { sendSubmission } from './submit-client.js';
import { verifyTarget } from './verify-wasm.js';

function announce(config: VerifierConfig): void {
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
}

/** The verifier's entry point. With no command it works the queue. */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = parseCommand(argv.length > 0 ? argv : ['run']);

  if (command.command === 'submit') {
    await submit(command);
    return;
  }

  // `--network` names the source network, over VERIFIER_SOURCE_NETWORK.
  const config = loadConfig(
    command.command === 'verify' && argv.some((a) => a.startsWith('--network'))
      ? { ...process.env, VERIFIER_SOURCE_NETWORK: command.network }
      : process.env,
  );
  setLogLevel(config.logLevel);

  switch (command.command) {
    case 'register':
      await registerVerifier(config);
      return;
    case 'verify': {
      await requireEligibility(config);
      const report = await verifyTarget(command.target, config);
      printReport(report, command.json);
      if (report.failed.length > 0) process.exitCode = 1;
      return;
    }
    case 'seed': {
      announce(config);
      const { done, failed } = await runSeeds(command.file, config);
      logger.info({ done, failed }, 'seed.finished');
      if (failed > 0) process.exitCode = 1;
      return;
    }
    case 'run': {
      announce(config);
      const stop = new AbortController();
      const onSignal = () => {
        // A second signal does not wait for the job in hand.
        if (stop.signal.aborted) process.exit(1);
        logger.info({}, 'verifier.stopping');
        stop.abort();
      };
      process.on('SIGTERM', onSignal);
      process.on('SIGINT', onSignal);
      await runLoop(config, stop.signal);
    }
  }
}

async function submit(command: Extract<Command, { command: 'submit' }>): Promise<void> {
  const { id, state } = await sendSubmission({
    server: command.server,
    token: process.env.VERIFIER_SUBMIT_TOKEN,
    submission: command.submission,
  });
  console.log(`${id} ${state}`);
}

main().catch((err: unknown) => {
  // Config errors are written to name the variable and never its secret value.
  const message = err instanceof Error ? err.message.replace(/^\[verifier\] /, '') : String(err);
  console.error(`[verifier] fatal: ${message}`);
  process.exit(1);
});
