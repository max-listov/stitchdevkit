import { mkdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import {
  type DevStandDeclaration,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';
import {
  resolveAccessibleDevStandExecutable,
  resolveDevStandExecutablePath,
  verifyDevStandExecutable,
} from './executable.ts';
import {
  readDevStandHostDefaults,
  resolveEffectiveDevStandOptions,
} from './host-defaults.ts';
import type { DevStandHostDefaults } from './host-defaults-contract.ts';
import {
  assertLinuxHost,
  assertRootForSystemUnitDir,
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  isSystemdUnitActive,
  requireSystemctlZero,
  resolveDevStandIdentity,
  waveStopCommandTimeoutMs,
} from './host-driver.ts';
import {
  findStaleDevStandUnits,
  readBoundedRegularFileNoFollow,
  type StaleDevStandUnit,
  verifyDevStandEnvFile,
  verifyDevStandOwnership,
  verifyNoHostUnitShadowing,
} from './ownership.ts';
import {
  checkOutsideQueueForDevStand,
  type OutsideQueueCheckResult,
  type ReleaseMemorySyncResult,
  syncReleaseMemoryForDevStand,
} from './policy-sync.ts';
import { type RenderedDevStandPlan, renderDevStandPlan } from './render.ts';

/** Output of `explainDevStand` (pure cross-platform plan + wave order). */
export interface ExplainDevStandResult {
  plan: RenderedDevStandPlan;
  startWaves: string[][];
  stopWaves: string[][];
}

interface AppliedDevStandUnit {
  roleId: string;
  unit: string;
  path: string;
  action: 'created' | 'updated' | 'unchanged';
  contentSha256: string;
}

/** Result of `applyDevStand`. */
export interface ApplyDevStandResult {
  id: string;
  repoRoot: string;
  slice: {
    unit: string;
    path: string;
    action: 'created' | 'preserved';
  };
  units: AppliedDevStandUnit[];
  staleUnits: StaleDevStandUnit[];
  memoryPolicy: ReleaseMemorySyncResult;
  outsideQueue: OutsideQueueCheckResult;
  warnings: string[];
}

/** Result of `removeDevStand`. */
export interface RemoveDevStandResult {
  id: string;
  repoRoot: string;
  stoppedWaves: string[][];
  removedUnits: string[];
  alreadyAbsentUnits: string[];
  memoryPolicy: ReleaseMemorySyncResult;
  warnings: string[];
}

/**
 * Preview the exact rendered systemd slice, `.service` units, and start/stop waves for a DEV
 * stand. Safe on macOS and Linux (makes zero `getent`/`systemctl` calls on non-Linux hosts).
 */
export async function explainDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  driver?: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  hostDefaults?: DevStandHostDefaults | null;
}): Promise<ExplainDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const hostDefaults =
    input.hostDefaults !== undefined
      ? input.hostDefaults
      : await readDevStandHostDefaults(driver.policyDir);
  const effective = resolveEffectiveDevStandOptions({
    cli: {
      ...(input.user !== undefined ? { user: input.user } : {}),
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.allowRoot !== undefined ? { allowRoot: input.allowRoot } : {}),
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    },
    hostDefaults,
  });
  const identity = await resolveDevStandIdentity({
    canonicalRepoRoot,
    driver,
    ...(effective.user !== undefined ? { user: effective.user } : {}),
    ...(effective.group !== undefined ? { group: effective.group } : {}),
    allowRoot: effective.allowRoot,
  });

  const resolvedExecutables: Record<string, string> = {};
  for (const role of input.declaration.roles) {
    const baseInput = {
      declared: role.command.executable,
      canonicalRepoRoot,
      ...(effective.bunPath !== undefined ? { bunPath: effective.bunPath } : {}),
      which: driver.which,
      ...(driver.whichAll !== undefined ? { whichAll: driver.whichAll } : {}),
      ...(effective.preferredBinDirs !== undefined
        ? { preferredBinDirs: effective.preferredBinDirs }
        : {}),
    };
    resolvedExecutables[role.id] =
      identity.uid >= 0
        ? await resolveAccessibleDevStandExecutable({
            ...baseInput,
            identity,
            strict: false,
          })
        : resolveDevStandExecutablePath(baseInput);
  }

  const plan = renderDevStandPlan({
    declaration: input.declaration,
    repoRoot: canonicalRepoRoot,
    user: identity.user,
    group: identity.group,
    resolvedExecutables,
  });

  const stopWaves = processStopWaves(
    input.declaration.roles.map((role) => ({
      name: role.id,
      ...(role.dependsOn ? { dependsOn: role.dependsOn } : {}),
    })),
    new Set(input.declaration.roles.map((role) => role.id)),
  );
  const startWaves = [...stopWaves].reverse();

  return { plan, startWaves, stopWaves };
}

/**
 * Preflight every ownership, shadowing, `envFile`, and executable guard across all roles before
 * writing a single file, then atomically reconcile units, reload systemd, enable units, sync
 * `release-memory.json`, and check `outside-queue.json`.
 */
export async function applyDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  driver?: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  syncMemoryPolicy?: boolean;
  hostDefaults?: DevStandHostDefaults | null;
}): Promise<ApplyDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertLinuxHost(driver, 'apply');
  assertRootForSystemUnitDir(driver, 'apply');

  const canonicalRepoRoot = await realpath(input.repoRoot);
  const hostDefaults =
    input.hostDefaults !== undefined
      ? input.hostDefaults
      : await readDevStandHostDefaults(driver.policyDir);
  const effective = resolveEffectiveDevStandOptions({
    cli: {
      ...(input.user !== undefined ? { user: input.user } : {}),
      ...(input.group !== undefined ? { group: input.group } : {}),
      ...(input.allowRoot !== undefined ? { allowRoot: input.allowRoot } : {}),
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    },
    hostDefaults,
  });
  const identity = await resolveDevStandIdentity({
    canonicalRepoRoot,
    driver,
    ...(effective.user !== undefined ? { user: effective.user } : {}),
    ...(effective.group !== undefined ? { group: effective.group } : {}),
    allowRoot: effective.allowRoot,
  });

  const resolvedExecutables: Record<string, string> = {};
  for (const role of input.declaration.roles) {
    resolvedExecutables[role.id] = await verifyDevStandExecutable({
      declared: role.command.executable,
      canonicalRepoRoot,
      ...(effective.bunPath !== undefined ? { bunPath: effective.bunPath } : {}),
      which: driver.which,
      ...(driver.whichAll !== undefined ? { whichAll: driver.whichAll } : {}),
      ...(effective.preferredBinDirs !== undefined
        ? { preferredBinDirs: effective.preferredBinDirs }
        : {}),
      identity,
    });
  }

  const checkedEnvFiles = new Set<string>();
  const envCandidates = [
    ...(input.declaration.envFile !== undefined ? [input.declaration.envFile] : []),
    ...input.declaration.roles.flatMap((role) =>
      role.envFile !== undefined ? [role.envFile] : [],
    ),
  ];
  for (const relativeEnvFile of envCandidates) {
    if (checkedEnvFiles.has(relativeEnvFile)) continue;
    checkedEnvFiles.add(relativeEnvFile);
    await verifyDevStandEnvFile({ canonicalRepoRoot, relativeEnvFile, identity });
  }

  const plan = renderDevStandPlan({
    declaration: input.declaration,
    repoRoot: canonicalRepoRoot,
    user: identity.user,
    group: identity.group,
    resolvedExecutables,
  });

  const slicePath = path.join(driver.systemdUnitDir, plan.slice.unit);
  const sliceRead = await readBoundedRegularFileNoFollow(slicePath);
  if (sliceRead.status === 'refused') {
    throw new DevStandRunnerRefusal(
      'dev-stand-ownership-refused',
      `slice unit ${sliceRead.detail}`,
    );
  }

  const existingByUnit = new Map<string, Uint8Array | null>();
  const absentUnits: string[] = [];
  for (const unitPlan of plan.units) {
    const unitPath = path.join(driver.systemdUnitDir, unitPlan.unit);
    const read = await readBoundedRegularFileNoFollow(unitPath);
    if (read.status === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
    }
    if (read.status === 'present') {
      verifyDevStandOwnership({
        unitPath,
        declarationId: input.declaration.id,
        roleId: unitPlan.roleId,
        canonicalRepoRoot,
        bytes: read.bytes,
      });
      existingByUnit.set(unitPlan.unit, read.bytes);
    } else {
      existingByUnit.set(unitPlan.unit, null);
      absentUnits.push(unitPlan.unit);
    }
  }

  if (absentUnits.length > 0) {
    const hostSnapshots = await driver.showUnits(absentUnits);
    for (const unit of absentUnits) {
      await verifyNoHostUnitShadowing({
        unit,
        systemdUnitDir: driver.systemdUnitDir,
        vendorUnitDirs: driver.vendorUnitDirs,
        showUnit: async (name) => hostSnapshots.get(name) ?? null,
      });
    }
  }

  await mkdir(driver.systemdUnitDir, { recursive: true });
  const sliceCreated = sliceRead.status === 'absent';
  if (sliceCreated) {
    await writeFileAtomic(slicePath, plan.slice.contents, {
      mode: 0o644,
      durability: 'directory',
    });
  }

  const appliedUnits: AppliedDevStandUnit[] = [];
  for (const unitPlan of plan.units) {
    const unitPath = path.join(driver.systemdUnitDir, unitPlan.unit);
    const existingBytes = existingByUnit.get(unitPlan.unit) ?? null;
    const existingSha = existingBytes === null ? null : sha256Hex(existingBytes);
    let action: AppliedDevStandUnit['action'];
    if (existingSha === null) {
      await writeFileAtomic(unitPath, unitPlan.contents, {
        mode: 0o644,
        durability: 'directory',
      });
      action = 'created';
    } else if (existingSha !== unitPlan.contentSha256) {
      await writeFileAtomic(unitPath, unitPlan.contents, {
        mode: 0o644,
        durability: 'directory',
      });
      action = 'updated';
    } else {
      action = 'unchanged';
    }
    appliedUnits.push({
      roleId: unitPlan.roleId,
      unit: unitPlan.unit,
      path: unitPath,
      action,
      contentSha256: unitPlan.contentSha256,
    });
  }

  requireSystemctlZero(
    await driver.runSystemctl(['daemon-reload']),
    'systemctl daemon-reload',
  );
  const unitNames = plan.units.map((entry) => entry.unit);
  requireSystemctlZero(
    await driver.runSystemctl(['enable', '--', ...unitNames]),
    `systemctl enable ${unitNames.join(' ')}`,
  );

  const memoryPolicy = await syncReleaseMemoryForDevStand({
    action: 'apply',
    declaration: input.declaration,
    policyDir: driver.policyDir,
    stateRoot: driver.stateRoot,
    explicitSync: Boolean(input.syncMemoryPolicy),
    ...(driver.releaseMemoryJudges !== undefined
      ? { liveJudge: driver.releaseMemoryJudges }
      : {}),
    ...(driver.now !== undefined ? { now: driver.now } : {}),
  });

  const outsideQueue = await checkOutsideQueueForDevStand({
    slice: input.declaration.slice,
    policyDir: driver.policyDir,
  });

  const staleUnits = await findStaleDevStandUnits({
    systemdUnitDir: driver.systemdUnitDir,
    declarationId: input.declaration.id,
    canonicalRepoRoot,
    declaredUnits: new Set(unitNames),
    declaredRoleIds: new Set(input.declaration.roles.map((role) => role.id)),
  });

  const warnings: string[] = [...memoryPolicy.warnings];
  if (outsideQueue.warning !== null) warnings.push(outsideQueue.warning);
  for (const stale of staleUnits) {
    warnings.push(
      `stale unit "${stale.unit}" (removed role "${stale.roleId}") remains in ${driver.systemdUnitDir}`,
    );
  }

  return {
    id: input.declaration.id,
    repoRoot: canonicalRepoRoot,
    slice: {
      unit: plan.slice.unit,
      path: slicePath,
      action: sliceCreated ? 'created' : 'preserved',
    },
    units: appliedUnits,
    staleUnits,
    memoryPolicy,
    outsideQueue,
    warnings,
  };
}

/**
 * Preflight ownership across ALL roles before removing anything, stop units in stop-wave order,
 * disable BEFORE unlinking, reload systemd, best-effort `reset-failed`, and remove the stand from
 * `release-memory.json`. Never deletes `<slice>`.
 */
export async function removeDevStand(input: {
  declaration: DevStandDeclaration;
  repoRoot: string;
  driver?: DevStandHostDriver;
  syncMemoryPolicy?: boolean;
}): Promise<RemoveDevStandResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertLinuxHost(driver, 'remove');
  assertRootForSystemUnitDir(driver, 'remove');

  const canonicalRepoRoot = await realpath(input.repoRoot);
  const roleById = new Map(input.declaration.roles.map((role) => [role.id, role]));
  const presentUnits: string[] = [];
  const alreadyAbsentUnits: string[] = [];

  for (const role of input.declaration.roles) {
    const unit = resolveDevStandRoleUnit(input.declaration.id, role);
    const unitPath = path.join(driver.systemdUnitDir, unit);
    const read = await readBoundedRegularFileNoFollow(unitPath);
    if (read.status === 'refused') {
      throw new DevStandRunnerRefusal('dev-stand-ownership-refused', read.detail);
    }
    if (read.status === 'present') {
      verifyDevStandOwnership({
        unitPath,
        declarationId: input.declaration.id,
        roleId: role.id,
        canonicalRepoRoot,
        bytes: read.bytes,
      });
      presentUnits.push(unit);
    } else {
      alreadyAbsentUnits.push(unit);
    }
  }

  const allUnits = input.declaration.roles.map((role) =>
    resolveDevStandRoleUnit(input.declaration.id, role),
  );
  const liveSnapshots = await driver.showUnits(allUnits);
  const stopWaves = processStopWaves(
    input.declaration.roles.map((role) => ({
      name: role.id,
      ...(role.dependsOn ? { dependsOn: role.dependsOn } : {}),
    })),
    new Set(input.declaration.roles.map((role) => role.id)),
  );

  const stoppedWaves: string[][] = [];
  for (const wave of stopWaves) {
    const waveRoles = wave
      .map((roleId) => roleById.get(roleId))
      .filter((role): role is NonNullable<typeof role> => role !== undefined);
    const activeWaveUnits = waveRoles
      .map((role) => resolveDevStandRoleUnit(input.declaration.id, role))
      .filter((unit) => isSystemdUnitActive(liveSnapshots.get(unit)));
    if (activeWaveUnits.length === 0) continue;
    const timeoutMs = waveStopCommandTimeoutMs(
      waveRoles.map((role) => role.stopTimeoutMs),
    );
    requireSystemctlZero(
      await driver.runSystemctl(['stop', '--', ...activeWaveUnits], { timeoutMs }),
      `systemctl stop ${activeWaveUnits.join(' ')}`,
    );
    stoppedWaves.push(activeWaveUnits);
  }

  if (presentUnits.length > 0) {
    requireSystemctlZero(
      await driver.runSystemctl(['disable', '--', ...presentUnits]),
      `systemctl disable ${presentUnits.join(' ')}`,
    );
    for (const unit of presentUnits) {
      await orNullWhenAbsent(() => unlink(path.join(driver.systemdUnitDir, unit)));
    }
  }

  requireSystemctlZero(
    await driver.runSystemctl(['daemon-reload']),
    'systemctl daemon-reload',
  );
  // tolerates: reset-failed exits non-zero when units are already unloaded or not in failed state.
  await driver.runSystemctl(['reset-failed', '--', ...allUnits]).catch(() => undefined);

  const memoryPolicy = await syncReleaseMemoryForDevStand({
    action: 'remove',
    declaration: input.declaration,
    policyDir: driver.policyDir,
    stateRoot: driver.stateRoot,
    explicitSync: Boolean(input.syncMemoryPolicy),
    ...(driver.releaseMemoryJudges !== undefined
      ? { liveJudge: driver.releaseMemoryJudges }
      : {}),
    ...(driver.now !== undefined ? { now: driver.now } : {}),
  });

  return {
    id: input.declaration.id,
    repoRoot: canonicalRepoRoot,
    stoppedWaves,
    removedUnits: presentUnits,
    alreadyAbsentUnits,
    memoryPolicy,
    warnings: [...memoryPolicy.warnings],
  };
}
