import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../engine/outcome-schema.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import type { DeployMode } from './schemas.ts';

export async function readReleaseEvidenceFile(input: {
  config: ReleaseDeployConfig;
  file: string;
  mode: DeployMode;
  ssh: string;
}): Promise<string> {
  if (input.mode === 'local') return readFile(input.file, 'utf8');
  return (
    await runStageCommand({
      command: input.ssh,
      args: [input.config.project.sshHost, buildRemoteShellCommand(['cat', input.file])],
      cwd: input.config.projectRoot,
      descendants: {
        leave:
          'an ssh ControlPersist master from the operator configuration serves the next connection',
      },
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
}

export function releaseAttemptArchivePath(
  runtimeRoot: string,
  identity: { sha: string; attemptId: string },
): string {
  return path.join(
    runtimeRoot,
    'state/runtime/attempts',
    `${identity.sha}-${identity.attemptId}.json`,
  );
}

export async function readReleaseAttemptArchive(input: {
  config: ReleaseDeployConfig;
  sha: string;
  attemptId: string;
  invocationId: string;
  mode: DeployMode;
  ssh: string;
}) {
  const file = releaseAttemptArchivePath(releaseRuntimeRoot(input.config.project), input);
  const attempt = ReleaseAttemptSchema.parse(
    JSON.parse(await readReleaseEvidenceFile({ ...input, file })),
  );
  if (
    attempt.sha !== input.sha ||
    attempt.attemptId !== input.attemptId ||
    attempt.invocationId !== input.invocationId
  )
    throw new Error('terminal-result-identity-mismatch');
  return attempt;
}

/** New receipts own their fresh report; historical receipts retain the latest projection. */
export async function readOutcome(input: {
  config: ReleaseDeployConfig;
  sha: string;
  mode: DeployMode;
  ssh: string;
}) {
  const root = releaseRuntimeRoot(input.config.project);
  const paths = {
    verification: path.join(root, 'state', input.config.project.verificationReportFile),
    receipt: path.join(root, 'state/runtime/receipts', `${input.sha}.json`),
  };
  const receipt = ReleaseLifecycleReceiptSchema.parse(
    JSON.parse(await readReleaseEvidenceFile({ ...input, file: paths.receipt })),
  );
  const verification = receipt.verificationReport;
  if (verification.sha !== input.sha || receipt.sha !== input.sha) {
    throw new Error('Production evidence does not match the requested exact SHA');
  }
  return {
    verification,
    receipt,
    paths,
  };
}
