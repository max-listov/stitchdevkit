import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ambientEnvironmentWith,
  runFiniteCommand,
  signalExitStatus,
} from '../packages/sdk/src/command.ts';
import { copyLooseObjects, handToGateAccount } from './gate-account.ts';
import { captureRunProof } from './gate-freshness-receipt.ts';
import { readGateRuntime } from './gate-runtime.ts';
import { describeGateSelection, resolveGateSelection } from './gate-selection.ts';
import { REPOSITORY_GATE_SELECTION_RULES } from './gate-selection-rules.ts';
import { takeGateSnapshot } from './gate-snapshot.ts';
import { stageLineWriter } from './gate-stage-output.ts';

/**
 * A stage that runs beside others writes its output marked by line; a stage alone uses the
 * terminal itself. It runs in a group of its own, so that its end is the end of everything it
 * started, and the operator's Ctrl-C, which the terminal gives to the gate alone, stops it here.
 */
export async function runOverlappingStage(
  entry: { name: string; argv: [string, ...string[]] },
  environment: ReturnType<typeof ambientEnvironmentWith>,
  cwd: string,
): Promise<number> {
  const out = stageLineWriter(entry.name, (line) => process.stdout.write(line));
  const err = stageLineWriter(entry.name, (line) => process.stderr.write(line));
  const ending = new AbortController();
  const end = () => ending.abort(new Error('gate-stage-caller-terminated'));
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, end);
  try {
    const outcome = await runFiniteCommand({
      argv: entry.argv,
      cwd,
      environment,
      descendants: 'terminate-after-leader',
      output: {
        stream: (bytes, channel) => (channel === 'stdout' ? out : err).write(bytes),
      },
      signal: ending.signal,
    });
    return outcome.exitCode ?? signalExitStatus(outcome.signal);
  } finally {
    out.end();
    err.end();
    for (const signal of signals) process.off(signal, end);
  }
}

/**
 * Snapshot the checkout, compute its gate selection and freshness proof, and hand the scratch
 * workspace to the unprivileged gate account before any stage executes.
 */
export async function prepareGateWorkspace(input: {
  checkout: string;
  scratchRoot: string;
  account: string;
  environment: NodeJS.ProcessEnv;
}) {
  const snapshot = await takeGateSnapshot({
    checkout: input.checkout,
    target: path.join(input.scratchRoot, 'tree'),
  });
  console.log(
    `→ gate snapshot ${snapshot.fingerprint.slice(0, 12)} of ${input.checkout}`,
  );
  /* Decided once, from the checkout's last whole green run or its release tag, and handed to every stage as a file. */
  const scope = await resolveGateSelection({
    root: input.checkout,
    rules: REPOSITORY_GATE_SELECTION_RULES,
    environment: input.environment,
  });
  const scopeFile = path.join(input.scratchRoot, 'gate-selection.json');
  await writeFile(scopeFile, JSON.stringify(scope));
  console.log(describeGateSelection(scope));
  /* Before the snapshot changes hands: root reads it while root still owns it. */
  const proof = await captureRunProof({
    checkout: input.checkout,
    snapshotRoot: snapshot.root,
    environment: input.environment,
  });
  await copyLooseObjects({ checkout: input.checkout, snapshot: snapshot.root });
  const runAs = {
    account: input.account,
    ...(await handToGateAccount({ scratch: input.scratchRoot, account: input.account })),
  };
  console.log(`→ stages run as the gate account ${runAs.account}`);
  const descriptor = path.join(input.scratchRoot, 'prepared-sdk', 'prepared-sdk.json');
  const runtime = await readGateRuntime();
  return { snapshot, scope, scopeFile, proof, runAs, descriptor, runtime };
}
