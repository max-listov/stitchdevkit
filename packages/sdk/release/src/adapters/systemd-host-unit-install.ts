import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  createRevisionBoundSystemdUnit,
  managedJournalPolicyArtifactPath,
  revisionBoundSystemdUnitArtifactPath,
} from '../supervisor/systemd-boot-binding.ts';
import { encodeSystemdAbsolutePath } from '../supervisor/systemd-unit-values.ts';
import { refuseHostUnitHidingItsPaths } from '../supervisor/unit-hidden-paths.ts';
import type { SystemdUnitInstallCheckpoint } from './systemd-host-driver.ts';
import {
  journalNamespaceActive,
  journalPolicyDestination,
  restartJournalNamespace,
} from './systemd-host-journal.ts';
import { hostCapture, hostRun, type SystemdHostRuntime } from './systemd-host-runtime.ts';
import {
  installedLogNamespace,
  journalPolicyChanged,
  needsEnable,
  readUnitFile,
} from './systemd-host-unit-files.ts';

const UNIT_FILE_MODE = 0o644;
const POLICY_DIRECTORY_MODE = 0o755;

function sha256(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

async function unlinkIfPresent(target: string): Promise<void> {
  await unlink(target).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
}

/*
 * `is-enabled` exits 0 for `enabled-runtime`, `static`, `indirect` and
 * `alias` as well as `enabled`; only the last is a persistent enablement a
 * repeated `enable` would reproduce, so only it may skip the `enable`.
 */
async function enablement(
  runtime: SystemdHostRuntime,
  unit: string,
): Promise<{ exitCode: number; state: string }> {
  const outcome = await runtime.capture(hostCapture('systemctl', ['is-enabled', unit]));
  return { exitCode: outcome.exitCode, state: outcome.stdout.trim() };
}

async function daemonReload(runtime: SystemdHostRuntime): Promise<void> {
  await runtime.run(hostRun('systemctl', ['daemon-reload']));
}

async function setEnabled(
  runtime: SystemdHostRuntime,
  unit: string,
  shouldEnable: boolean,
): Promise<void> {
  await runtime.run(hostRun('systemctl', [shouldEnable ? 'enable' : 'disable', unit]));
}

/** Puts the unit and its journal policy back as the checkpoint recorded them. */
export async function restoreInstalledUnit(
  runtime: SystemdHostRuntime,
  checkpoint: SystemdUnitInstallCheckpoint,
): Promise<void> {
  const destination = path.join(runtime.systemdRoot, 'system', checkpoint.unit);
  if (!checkpoint.previousContents && !checkpoint.wasEnabled) {
    const current = await enablement(runtime, checkpoint.unit);
    if (current.state === 'enabled' || current.state === 'enabled-runtime') {
      await setEnabled(runtime, checkpoint.unit, false);
    }
  }
  if (checkpoint.previousContents) {
    await writeFileAtomic(destination, checkpoint.previousContents, {
      mode: UNIT_FILE_MODE,
    });
  } else {
    await unlinkIfPresent(destination);
  }
  if (checkpoint.logNamespace) {
    const policyDestination = journalPolicyDestination(runtime, checkpoint.logNamespace);
    if (checkpoint.previousLogPolicy) {
      await mkdirExactMode(path.dirname(policyDestination), {
        mode: POLICY_DIRECTORY_MODE,
        recursive: true,
      });
      await writeFileAtomic(policyDestination, checkpoint.previousLogPolicy, {
        mode: UNIT_FILE_MODE,
      });
    } else {
      await unlinkIfPresent(policyDestination);
    }
    await restartJournalNamespace(runtime, checkpoint.logNamespace);
  }
  await daemonReload(runtime);
  if (checkpoint.previousContents || checkpoint.wasEnabled) {
    await setEnabled(runtime, checkpoint.unit, checkpoint.wasEnabled);
  } else {
    await runtime.capture(
      hostCapture('systemctl', ['reset-failed', '--', checkpoint.unit]),
    );
  }
}

/** One `daemon-reload` for every deferred install, then the enables they need. */
export async function commitUnits(
  runtime: SystemdHostRuntime,
  checkpoints: readonly SystemdUnitInstallCheckpoint[],
): Promise<void> {
  if (checkpoints.length === 0) return;
  await daemonReload(runtime);
  for (const checkpoint of checkpoints) {
    if (checkpoint.enable) await setEnabled(runtime, checkpoint.unit, true);
  }
}

/** The revision-bound unit bytes, refused when missing or when their digest is not the expected one. */
async function readVerifiedUnit(
  context: ReleaseProcessContext,
  unit: string,
  expectedSha256: string,
): Promise<{ contents: Uint8Array; digest: string }> {
  const contents = await readUnitFile(
    revisionBoundSystemdUnitArtifactPath(context.releaseRoot, unit),
  );
  if (!contents) throw new Error(`Revision-bound systemd unit is missing: ${unit}`);
  const digest = sha256(contents);
  if (digest !== expectedSha256) {
    throw new Error(`Revision-bound systemd unit digest mismatch: ${unit}`);
  }
  return { contents, digest };
}

/**
 * The unit the project's declaration renders for `unit`. Its journal-policy
 * digest binds the artifact only when the declaration renders exactly the
 * installed bytes.
 */
function declaredUnit(context: ReleaseProcessContext, unit: string) {
  const processes = context.project.processSupervisor.runtimeBindings?.processes ?? {};
  return createRevisionBoundSystemdUnit({
    project: context.project,
    releaseSha: context.sha,
    ...(context.issuedPorts ? { issuedPorts: context.issuedPorts } : {}),
    processName:
      Object.entries(processes).find(([, binding]) => binding.unit === unit)?.[0] ?? '',
    binding: Object.values(processes).find((binding) => binding.unit === unit) ?? {
      unit,
    },
  });
}

/**
 * Writes the unit's journal policy and restarts its namespace when needed.
 *
 * The same policy bytes need no journal restart, but only while the namespace
 * is running: after a failed restart the new bytes can sit on disk unapplied,
 * and trusting them would skip the restart forever.
 */
async function installJournalPolicy(
  runtime: SystemdHostRuntime,
  input: {
    context: ReleaseProcessContext;
    unit: string;
    logNamespace: string;
    previousLogPolicy: Uint8Array | null | undefined;
    expectedPolicySha256: string | null | undefined;
  },
): Promise<void> {
  const { unit, logNamespace } = input;
  const policyContents = await readUnitFile(
    managedJournalPolicyArtifactPath(input.context.releaseRoot, unit),
  );
  if (!policyContents) throw new Error(`Managed journal policy is missing: ${unit}`);
  if (
    input.expectedPolicySha256 &&
    sha256(policyContents) !== input.expectedPolicySha256
  ) {
    throw new Error(`Managed journal policy digest mismatch: ${unit}`);
  }
  const policyDestination = journalPolicyDestination(runtime, logNamespace);
  await mkdirExactMode(path.dirname(policyDestination), {
    mode: POLICY_DIRECTORY_MODE,
    recursive: true,
  });
  await writeFileAtomic(policyDestination, policyContents, { mode: UNIT_FILE_MODE });
  if (
    journalPolicyChanged(input.previousLogPolicy, policyContents) ||
    !(await journalNamespaceActive(runtime, logNamespace))
  ) {
    await restartJournalNamespace(runtime, logNamespace);
  }
}

/**
 * Refuse to replace a unit file this deployment did not write.
 *
 * Unit names are declared by the project, and nothing stops a declaration from
 * naming `nginx.service` or another deployment's unit: the install used to
 * overwrite whatever was there, and a rollback restored it only if this release
 * failed. Every unit this deployment renders writes into its own runtime root's
 * state with `ReadWritePaths=` — a line present since the first revision-bound
 * unit, and a root belongs to exactly one deployment — so a file that carries
 * that line is this deployment's, one that does not is somebody else's, and an
 * absent file is a first install.
 */
function assertUnitIsOurs(
  context: ReleaseProcessContext,
  destination: string,
  existing: Uint8Array | null,
): void {
  if (!existing) return;
  const marker = `ReadWritePaths=${encodeSystemdAbsolutePath(
    path.join(releaseRuntimeRoot(context.project), 'state'),
    'ReadWritePaths',
  )}`;
  const lines = new TextDecoder().decode(existing).split('\n');
  if (lines.includes(marker)) return;
  const owner = lines
    .find((line) => line.startsWith('Description='))
    ?.slice('Description='.length);
  throw new Error(
    `systemd-unit-foreign: ${destination} exists and was not written by this deployment (no ${marker})${owner ? `; it describes itself as "${owner}"` : ''}. Nothing was changed; rename the declared unit or remove that file.`,
  );
}

/**
 * Installs a revision-bound unit, rolling the host back to its checkpoint when
 * the install fails. A rollback that fails too is reported with the install
 * failure, never instead of it.
 */
export async function installUnit(
  runtime: SystemdHostRuntime,
  context: ReleaseProcessContext,
  unit: string,
  expectedSha256: string,
  options?: { commit: 'now' | 'deferred' },
): Promise<SystemdUnitInstallCheckpoint> {
  const { contents, digest } = await readVerifiedUnit(context, unit, expectedSha256);
  const destination = path.join(runtime.systemdRoot, 'system', unit);
  refuseHostUnitHidingItsPaths(destination, contents);
  const desired = declaredUnit(context, unit);
  /*
   * The journal follows the unit being installed, not the project doing the
   * installing. A rollback installs the retained release's own unit — its
   * digest proved by the retained binding — while `context.project` is the
   * candidate's declaration, so rendering the journal from that declaration
   * would demand a policy the retained release never had. The namespace is read
   * from the artifact; the declaration's policy digest is checked only when the
   * declaration renders exactly this unit.
   */
  const logNamespace = installedLogNamespace(contents);
  const previousContents = await readUnitFile(destination);
  assertUnitIsOurs(context, destination, previousContents);
  const enablementBefore = await enablement(runtime, unit);
  const checkpoint: SystemdUnitInstallCheckpoint = {
    unit,
    previousContents,
    wasEnabled: enablementBefore.exitCode === 0,
    ...(logNamespace
      ? {
          logNamespace,
          previousLogPolicy: await readUnitFile(
            journalPolicyDestination(runtime, logNamespace),
          ),
        }
      : {}),
  };
  try {
    if (logNamespace) {
      await installJournalPolicy(runtime, {
        context,
        unit,
        logNamespace,
        previousLogPolicy: checkpoint.previousLogPolicy,
        expectedPolicySha256:
          desired?.sha256 === digest ? desired.logPolicySha256 : undefined,
      });
    }
    await writeFileAtomic(destination, contents, { mode: UNIT_FILE_MODE });
    /*
     * `enable` only creates the links `[Install]` names. A unit that is already
     * enabled with the same `[Install]` section would get the same links back,
     * for 0.4 s of every release per process; a changed section, or a unit not
     * yet enabled, is still enabled.
     */
    const enable = needsEnable(
      { state: enablementBefore.state, previousContents: checkpoint.previousContents },
      contents,
    );
    if (options?.commit === 'deferred') return { ...checkpoint, enable };
    await daemonReload(runtime);
    if (enable) await setEnabled(runtime, unit, true);
    return checkpoint;
  } catch (error) {
    try {
      await restoreInstalledUnit(runtime, checkpoint);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `systemd-unit-install-rollback-failed: ${unit}`,
      );
    }
    throw error;
  }
}
