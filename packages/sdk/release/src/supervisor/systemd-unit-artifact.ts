import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { readlinkOrNull } from '../../../src/fs-presence.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { parseSystemdAnalyzeVerify } from '../foreign-text/systemd-analyze.ts';
import { readRecordedReleaseUnits } from '../runtime/release-units.ts';
import {
  createRevisionBoundSystemdUnits,
  revisionBoundSystemdUnitArtifactPath,
} from './systemd-boot-binding.ts';
import { createScheduledSystemdUnitsOf } from './systemd-schedule-units.ts';
import { createStandbySystemdUnits } from './systemd-standby-units.ts';
import { decodeExecStart } from './systemd-unit-values.ts';

/**
 * Validate the exact immutable artifacts with the target parser. The artifact
 * digest is checked before execution, so parser acceptance is bound to the
 * same bytes later installed by the supervisor.
 *
 * The digest is the one the release recorded when it was prepared (`readRecordedReleaseUnits`):
 * the unit files are the release's, and a later DevKit renders the lines it owns differently, so
 * a release prepared by another version is held to its own bytes, not to today's rendering. Every
 * unit the declaration names must be recorded; a release without a manifest is held to the
 * rendering.
 */
export async function verifyRevisionBoundSystemdUnits(input: {
  project: ReleaseProject;
  releaseSha: string;
  releaseRoot: string;
  issuedPorts: Readonly<Record<string, string>> | undefined;
  standbyPorts?: Readonly<Record<string, string>> | undefined;
}): Promise<void> {
  if (process.platform !== 'linux') return;
  const units = [
    ...createRevisionBoundSystemdUnits({
      project: input.project,
      releaseSha: input.releaseSha,
      issuedPorts: input.issuedPorts,
    }),
    ...createScheduledSystemdUnitsOf(input).flatMap((one) => [one.service, one.timer]),
  ];
  const standbyUnits = createStandbySystemdUnits({
    project: input.project,
    releaseSha: input.releaseSha,
    issuedPorts: input.issuedPorts,
    standbyPorts: input.standbyPorts,
  });
  /* A release with no unit of the engine's has nothing to verify, and its manifest is not read. */
  if (units.length === 0 && standbyUnits.length === 0) return;
  const recorded = await readRecordedReleaseUnits(input.releaseRoot);
  const recordedSha = new Map(recorded?.map((unit) => [unit.unit, unit.sha256]) ?? []);
  for (const unit of units) {
    const expectedSha256 = recorded === null ? unit.sha256 : recordedSha.get(unit.unit);
    if (expectedSha256 === undefined)
      throw new Error(
        `Revision-bound systemd unit is not recorded by the release: ${unit.unit}`,
      );
    const artifact = revisionBoundSystemdUnitArtifactPath(input.releaseRoot, unit.unit);
    await verifySystemdUnitArtifact({
      artifact,
      unit: unit.unit,
      expectedSha256,
      cwd: input.releaseRoot,
    });
  }
  for (const unit of standbyUnits) {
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
  /* The digest holds the text of the unit; where the link in it leads is a fact of the disk. */
  const start = decodeExecStart(new TextDecoder().decode(bytes));
  if (start?.link && (await readlinkOrNull(start.link)) !== start.argv[0]) {
    throw new Error(
      `Revision-bound systemd unit ${input.unit} starts through ${start.link}, which does not lead to ${start.argv[0]}`,
    );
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
