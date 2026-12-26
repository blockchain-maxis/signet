/** What `check_upgrade` answers: what an upgrade changed, and who signed a check of it. */
import { z } from 'zod';
import type { Bundle } from './bundle.ts';
import type { Verification } from './reads.ts';
import { count, quotable, txUrl } from './report.ts';

const signedCheck = z.object({
  verifier: z.object({ handle: z.string().nullable(), address: z.string() }),
  result: z.string(),
  tx: z.string().nullable(),
  txUrl: z.string().nullable(),
});

export const upgradeShape = {
  headline: z.string().describe('The same words as `/upgrade/{bundleHash}` on Signet.'),
  bundleHash: z.string(),
  bundleVersion: z.number(),
  contract: z.string(),
  network: z.string().describe("The network's name, or its passphrase when it is not named."),
  protocol: z.number(),
  ledger: z.number().describe('The ledger the state was read at.'),
  deployedWasmHash: z.string(),
  localWasmHash: z.string().describe('The proposed build.'),
  callsReplayed: z.number(),
  nowFail: z.array(z.string()).describe('Calls that worked on the deployed code and now fail.'),
  returnChanged: z.array(z.string()).describe('Calls that return a different value.'),
  signedChecks: z
    .array(signedCheck)
    .nullable()
    .describe('Upgrade checks signed on-chain for this exact bundle. Null when not looked up.'),
};

const upgrade = z.object(upgradeShape);
export type Upgrade = z.infer<typeof upgrade>;

/** The headline of a version 2 bundle's report. Same rules as the web page's `summariseReport`. */
function reportHeadline(report: NonNullable<Bundle['report']>): string {
  const replays = report.replays.filter((r) => r.group !== 'ignored' && r.group !== 'expected');
  const inGroup = (group: string) => replays.filter((r) => r.group === group).length;
  const total = replays.length;
  const calls = total > 0 && replays.every((r) => r.source === 'real') ? 'real calls' : 'calls';
  if (inGroup('breaking')) return `${inGroup('breaking')} of ${total} ${calls} would now break`;
  if (report.result === 'failed') return 'This upgrade failed its check';
  if (inGroup('behavioural')) {
    return `${inGroup('behavioural')} of ${total} ${calls} would behave differently`;
  }
  if (inGroup('cost')) return `${inGroup('cost')} of ${total} ${calls} would cost differently`;
  if (total === 0) return 'No calls were replayed';
  return `No difference found in ${total} replayed ${calls}`;
}

/** A version 1 bundle has no report, only what each call returned. */
function outcomeHeadline(total: number, nowFail: number, returnChanged: number): string {
  if (nowFail) return `${nowFail} of ${total} calls would now fail`;
  if (returnChanged) return `${returnChanged} of ${total} calls would return a different value`;
  if (total === 0) return 'No calls were replayed';
  return `No difference found in ${total} replayed calls`;
}

export function buildUpgrade(bundle: Bundle, verification: Verification | null): Upgrade {
  const nowFail = bundle.expected.filter((e) => e.a.outcome === 'ok' && e.b.outcome === 'error');
  const returnChanged = bundle.expected.filter(
    (e) =>
      e.a.outcome === 'ok' &&
      e.b.outcome === 'ok' &&
      (e.a.return_value_xdr ?? '') !== (e.b.return_value_xdr ?? ''),
  );
  const total = bundle.expected.length;
  // Without a registry nobody was asked, which is not the same as nobody signing.
  const checks = verification?.registry ? verification.upgradeChecks : undefined;
  return {
    headline: bundle.report
      ? reportHeadline(bundle.report)
      : outcomeHeadline(total, nowFail.length, returnChanged.length),
    bundleHash: bundle.bundleHash,
    bundleVersion: bundle.version,
    contract: bundle.fork.contract,
    network: bundle.network.name ?? bundle.network.passphrase,
    protocol: bundle.network.protocol,
    ledger: bundle.fork.ledger,
    deployedWasmHash: bundle.wasm.deployed.sha256,
    localWasmHash: bundle.wasm.local.sha256,
    callsReplayed: total,
    nowFail: nowFail.map((e) => e.name),
    returnChanged: returnChanged.map((e) => e.name),
    signedChecks:
      checks
        ?.filter((c) => c.signed && c.bundleHash === bundle.bundleHash)
        .map((c) => ({
          verifier: { handle: c.verifier.handle, address: c.verifier.address },
          result: c.result,
          tx: c.tx,
          txUrl: txUrl(verification?.registry?.network, c.tx),
        })) ?? null,
  };
}

const MAX_NAMED = 10;

/** Call names come from the bundle, so only plain ones are quoted. */
function named(calls: string[]): string {
  const plain = calls.flatMap((c) => quotable(c, /^[\w.-]{1,64}( \d{1,5})?$/) ?? []);
  const shown = plain.slice(0, MAX_NAMED);
  const rest = calls.length - shown.length;
  if (shown.length === 0) return 'named in the structured output';
  return shown.join(', ') + (rest > 0 ? ` and ${rest} more` : '');
}

function signedText(u: Upgrade): string {
  if (u.signedChecks === null) {
    return 'Signet could not look up signed upgrade checks right now, so there may be some.';
  }
  if (u.signedChecks.length === 0) return 'Nobody has signed an upgrade check for this bundle.';
  const items = u.signedChecks.map((c) => {
    const handle = quotable(c.verifier.handle, /^[a-z0-9_-]{1,32}$/);
    const who = handle
      ? `@${handle}`
      : `${c.verifier.address.slice(0, 1)}…${c.verifier.address.slice(-4)}`;
    const result =
      c.result === 'Passed' ? 'passed' : c.result === 'Failed' ? 'failed' : 'no pass or fail';
    return `${who}: ${result}${c.tx ? ` (tx ${c.tx.slice(0, 8)}…)` : ''}`;
  });
  return `${count(items.length, 'signed upgrade check')} for this bundle: ${items.join('; ')}.`;
}

export function describeUpgrade(u: Upgrade): string {
  const lines = [
    `${u.headline}.`,
    `Contract ${u.contract.slice(0, 1)}…${u.contract.slice(-4)}, protocol ${u.protocol}, ledger ${u.ledger}. ` +
      `Code ${u.deployedWasmHash.slice(0, 8)}… → ${u.localWasmHash.slice(0, 8)}….`,
    `${count(u.callsReplayed, 'call')} replayed on both.`,
  ];
  if (u.nowFail.length > 0) {
    lines.push(`${count(u.nowFail.length, 'call')} would now fail: ${named(u.nowFail)}.`);
  }
  if (u.returnChanged.length > 0) {
    lines.push(
      `${count(u.returnChanged.length, 'call')} would return a different value: ${named(u.returnChanged)}.`,
    );
  }
  lines.push(
    signedText(u),
    'The bundle has not been edited since export. Signet did not run it again here: ' +
      '`signet sandbox replay` does.',
  );
  return lines.join('\n');
}
