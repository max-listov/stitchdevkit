import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { gateToolIdentity } from '../../../src/gate-attestation.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';
import {
  type TransportGateEvidence,
  TransportGateEvidenceSchema,
} from '../engine/schema-core.ts';
import {
  type ExecutedGateEvidence,
  releaseGateDeclarationDigest,
  sealed,
} from '../plan/gate-execution.ts';
import {
  boundReleaseRunnerProgram,
  type ReleaseRunnerProgram,
  type ReleaseRunnerSource,
} from '../runner/release-runner-program.ts';
import { bundleRuntimeProgram } from '../runtime/artifact.ts';
import {
  directGateDeclarationDigest,
  exactSourceDigest,
  runnerDigest,
} from './direct-gate-evidence.ts';

const HOSTED_RUNNER_ENVIRONMENT: string[] = [
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
  'GITHUB_REPOSITORY',
  'GITHUB_WORKFLOW_REF',
];

/**
 * The same bundled bytes the transport publishes, even when the CLI runs TypeScript, and for a
 * runner DevKit generates, the bytes of that runner rather than of the program that runs it.
 */
export async function hostedRunnerDigest(runner: ReleaseRunnerProgram): Promise<string> {
  if (!runner.files && !runner.entrypoint.endsWith('.ts'))
    return runnerDigest(runner.entrypoint);
  const { executable } = await bundleRuntimeProgram({
    entrypoint: runner.entrypoint,
    ...(runner.files ? { files: runner.files, graphEntry: runner.graphRoot } : {}),
    ...(runner.targets === undefined ? {} : { targets: runner.targets }),
    entry: 'release-runner.js',
    minify: true,
  });
  return sha256Hex(Buffer.from(await executable.arrayBuffer()));
}

/**
 * Record that this hosted runner executed the named gates on its own checkout.
 *
 * The provenance comes from the runner's environment and nowhere else: a
 * machine without the GitHub Actions variables cannot produce this file, which
 * is the property that keeps locally manufactured evidence out of the class.
 * The SHA is read from the checkout the gates actually ran in, not accepted as
 * an argument, so the evidence cannot claim a commit it did not test.
 */
export async function writeTransportGateEvidence(input: {
  projectRoot: string;
  outputPath: string;
  project: RepositoryReleaseProject;
  execution: ExecutedGateEvidence;
  /** The runner the transport publishes: the runner file, or the one generated from the declaration. */
  runner: ReleaseRunnerSource;
  startedAt: Date;
  environment: Record<string, string | undefined>;
}): Promise<TransportGateEvidence> {
  if (
    !sealed(input.execution) ||
    input.execution.projectRoot !== path.resolve(input.projectRoot)
  )
    throw new Error(
      'Transport gate evidence requires engine-issued execution on this tree',
    );
  if (input.execution.declarationDigest !== releaseGateDeclarationDigest(input.project))
    throw new Error('Transport gate declaration differs from issued execution');
  if (input.execution.gates.length === 0)
    throw new Error('No source gates executed; no transport gate receipt is issued');
  const definitions = input.project.componentCommands?.gates;
  if (!definitions)
    throw new Error('Monolithic gates cannot issue source transport coverage');
  if (
    definitions &&
    input.execution.gates.some((id) => definitions[id]?.execution !== 'source')
  )
    throw new Error('Transport receipt may contain only declared source gates');
  const missing = HOSTED_RUNNER_ENVIRONMENT.filter((name) => !input.environment[name]);
  if (missing.length > 0) {
    throw new Error(
      `Transport gate evidence requires a hosted runner; missing ${missing.join(', ')}`,
    );
  }
  const sha = GitShaSchema.parse(
    (
      await runStageCommand({
        command: 'git',
        args: ['rev-parse', 'HEAD'],
        cwd: input.projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout,
  );
  const finishedAt = new Date();
  const toolIdentity = gateToolIdentity();
  const sourceDigest = await exactSourceDigest({
    repositoryRoot: input.projectRoot,
    sha,
  });
  const runnerSha256 = await hostedRunnerDigest(
    await boundReleaseRunnerProgram(input.runner),
  );
  const content = {
    schemaVersion: 4,
    sha,
    gates: [...input.execution.gates],
    sourceDigest,
    runnerSha256,
    toolIdentity,
    gatePlanDigest: directGateDeclarationDigest({
      project: input.project,
      sourceDigest,
      runnerSha256,
      toolIdentity,
    }),
    timing: {
      id: 'source-gates',
      startedAt: input.startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - input.startedAt.getTime(),
    },
    provenance: {
      kind: 'github-actions',
      runId: input.environment.GITHUB_RUN_ID,
      runAttempt: input.environment.GITHUB_RUN_ATTEMPT,
      repository: input.environment.GITHUB_REPOSITORY,
      workflowRef: input.environment.GITHUB_WORKFLOW_REF,
    },
  };
  const evidence = TransportGateEvidenceSchema.parse({
    ...content,
    evidenceDigest: canonicalDigest(content),
  });
  const outputPath = path.resolve(input.outputPath);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${canonicalJson(evidence)}\n`);
  operatorLine(`✓ transport gate evidence written: ${outputPath}`);
  return evidence;
}

export async function readTransportGateEvidence(
  filePath: string,
): Promise<TransportGateEvidence> {
  return TransportGateEvidenceSchema.parse(JSON.parse(await readFile(filePath, 'utf8')));
}
