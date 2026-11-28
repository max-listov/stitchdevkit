#!/usr/bin/env bun

import path from 'node:path';
import {
  acquireRunScratch,
  commandText,
  declaredEnvironment,
  describeSweptRunScratch,
  fileSha256,
  type RunScratch,
  runFiniteCommand,
} from 'stitchdevkit';
import {
  createMixedGenerationConformanceReceipt,
  MixedGenerationLifecycleEvidenceSchema,
  type MixedGenerationRestartProof,
} from 'stitchdevkit/release';
import { z } from 'zod';
import { isolatedTestEnvironment } from './coverage-test-run.ts';
import { enterGateRun } from './gate-run-admission.ts';

const LifecycleOutputSchema = z.strictObject({
  mixedGenerationLifecycleEvidence: MixedGenerationLifecycleEvidenceSchema,
});

const root = path.resolve(import.meta.dir, '..');

function sourceSha256(relativeFile: string): Promise<string> {
  return fileSha256(path.join(root, relativeFile));
}

/** One proof is a single named test; its report is bounded and a hung test is stopped. */
const PROOF_TIMEOUT_MS = 30 * 60_000;
const PROOF_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

async function runProof(
  scratch: RunScratch,
  input: {
    file: string;
    testName: string;
  },
): Promise<{ stdout: string; durationMs: number }> {
  const startedAt = performance.now();
  const outcome = await runFiniteCommand({
    argv: ['bun', 'test', '--isolate', input.file, '--test-name-pattern', input.testName],
    cwd: root,
    environment: declaredEnvironment(isolatedTestEnvironment(Bun.env, scratch.root)),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PROOF_OUTPUT_MAX_BYTES } },
    timeoutMs: PROOF_TIMEOUT_MS,
  });
  const stdout = commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
  if (outcome.exitCode !== 0) {
    process.stderr.write(stdout);
    process.stderr.write(
      commandText(outcome, 'stderr', { trim: false, invalid: 'replace' }),
    );
    throw new Error(`Conformance proof failed: ${input.testName}`);
  }
  return {
    stdout,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}

function readLifecycleEvidence(stdout: string) {
  for (const line of stdout.split('\n').toReversed()) {
    if (!line.includes('mixedGenerationLifecycleEvidence')) continue;
    try {
      return LifecycleOutputSchema.parse(JSON.parse(line))
        .mixedGenerationLifecycleEvidence;
    } catch {
      // tolerates: a line of the proof's output that is not the evidence JSON; earlier lines are tried, and the error below names the absence.
    }
  }
  throw new Error('Lifecycle proof emitted no bounded machine-readable evidence');
}

/*
 * The proofs run inside a scratch this script owns, as the gate's own suite does.
 * They drive a real release engine, which asks PM2 about the node; run with the
 * caller's environment that question started a PM2 daemon in the caller's home
 * and nothing ever stopped it — one orphaned daemon per release, found five deep
 * on a shared host. In the scratch the daemon's home is the run's, and the
 * scratch stops whatever was started inside it before it goes.
 */
async function conformance(): Promise<number> {
  const scratch = await acquireRunScratch({
    prefix: 'conformance',
    onSweep: (swept) => console.error(`→ ${describeSweptRunScratch(swept)}`),
  });
  try {
    const lifecycle = await runProof(scratch, {
      file: 'packages/sdk/release/test/selective-activation.test.ts',
      testName: 'canonical mixed-generation lifecycle',
    });
    const applicationRestartInput = {
      file: 'packages/sdk/release/test/host-apps.test.ts',
      testName: 'restart is exact, intent-first and refuses an ambiguous alias',
    };
    const applicationRestart = await runProof(scratch, applicationRestartInput);
    const residentReaderInput = {
      file: 'packages/sdk/release/test/host-apps-install.test.ts',
      testName:
        'reloads and restarts a running resident reader before old bytes can be reclaimed',
    };
    const residentReaderRestart = await runProof(scratch, residentReaderInput);

    const restartProofs: [MixedGenerationRestartProof, MixedGenerationRestartProof] = [
      {
        kind: 'application-restart',
        status: 'passed',
        testName: applicationRestartInput.testName,
        sourceSha256: await sourceSha256(applicationRestartInput.file),
        durationMs: applicationRestart.durationMs,
      },
      {
        kind: 'resident-reader-restart',
        status: 'passed',
        testName: residentReaderInput.testName,
        sourceSha256: await sourceSha256(residentReaderInput.file),
        durationMs: residentReaderRestart.durationMs,
      },
    ];

    const receipt = createMixedGenerationConformanceReceipt({
      lifecycle: readLifecycleEvidence(lifecycle.stdout),
      restartProofs,
      finishedAt: new Date().toISOString(),
    });
    console.log(JSON.stringify(receipt));
  } finally {
    await scratch.release();
  }
  return 0;
}

process.exit(
  await enterGateRun({
    label: 'stitchdevkit-gates',
    script: import.meta.path,
    run: conformance,
  }),
);
