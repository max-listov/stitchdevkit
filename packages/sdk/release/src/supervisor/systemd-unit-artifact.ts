import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { sha256Hex } from '../../../src/canonical-json.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { parseSystemdAnalyzeVerify } from '../foreign-text/systemd-analyze.ts';
import {
  createRevisionBoundSystemdUnits,
  revisionBoundSystemdUnitArtifactPath,
} from './systemd-boot-binding.ts';

/**
 * Validate the exact immutable artifacts with the target parser. The artifact
 * digest is checked before execution, so parser acceptance is bound to the
 * same bytes later installed by the supervisor.
 */
export async function verifyRevisionBoundSystemdUnits(input: {
  project: ReleaseProject;
  releaseSha: string;
  releaseRoot: string;
  issuedPorts: Readonly<Record<string, string>> | undefined;
}): Promise<void> {
  if (process.platform !== 'linux') return;
  for (const unit of createRevisionBoundSystemdUnits({
    project: input.project,
    releaseSha: input.releaseSha,
    issuedPorts: input.issuedPorts,
  })) {
    const artifact = revisionBoundSystemdUnitArtifactPath(input.releaseRoot, unit.unit);
    await verifySystemdUnitArtifact({
      artifact,
      unit: unit.unit,
      expectedSha256: unit.sha256,
      cwd: input.releaseRoot,
    });
  }
}

export async function verifySystemdUnitArtifact(input: {
  artifact: string;
  unit: string;
  expectedSha256: string;
  cwd: string;
}): Promise<void> {
  if (process.platform !== 'linux') return;
  const handle = await open(
    input.artifact,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ELOOP') {
      throw new Error(`Revision-bound systemd unit is not a regular file: ${input.unit}`);
    }
    throw error;
  });
  let bytes: Uint8Array;
  try {
    const status = await handle.stat();
    if (!status.isFile()) {
      throw new Error(`Revision-bound systemd unit is not a regular file: ${input.unit}`);
    }
    if (status.size > 1_048_576) {
      throw new Error(`Revision-bound systemd unit exceeds bounded size: ${input.unit}`);
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const observed = sha256Hex(bytes);
  if (observed !== input.expectedSha256) {
    throw new Error(`Revision-bound systemd unit digest mismatch: ${input.unit}`);
  }
  const result = await runStageCommand({
    command: 'systemd-analyze',
    args: ['verify', input.artifact],
    cwd: input.cwd,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (parseSystemdAnalyzeVerify(result.stderr) === 'parser-rejected') {
    const detail = result.stderr || result.stdout || `exit ${result.exitCode}`;
    throw new Error(
      `Revision-bound systemd unit parser rejected ${input.unit}: ${detail}`,
    );
  }
}
