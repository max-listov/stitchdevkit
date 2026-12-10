import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { readRunAdmissions } from '../../src/run/admission.ts';
import {
  type RunAdmission,
  writeRunAdmissions,
} from '../../src/run/admission-registry.ts';
import type { RunWorkloadManifest } from '../../src/run/workload/contract.ts';

const roots = temporaryRoots();

export const GUARD_ADMISSION_ID = 'c01bfe0f-47fc-49ed-93bc-b41e94ef534c';
export const GUARD_UNIT = `devkit-workload-${GUARD_ADMISSION_ID}.scope`;

/** A real node state root and scratch root, a manifest naming them, and the admission the supervisor would have written. */
export interface GuardWorld {
  stateRoot: string;
  scratchRoot: string;
  manifest: RunWorkloadManifest;
  /** The registry entry of the manifest, in `phase` (pending until the fence persists running). */
  entry: RunAdmission;
}

async function ownProcessInstance(): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return own.instance;
}

/**
 * The state the guard finds when its supervisor admitted it: one pending admission for the
 * manifest's unit, registered in a real registry file under a temporary state root. A test
 * edits `entry` and calls `seedAdmission` again to describe a different registry.
 */
export async function guardWorld(
  overrides: Partial<RunWorkloadManifest> = {},
): Promise<GuardWorld> {
  const stateRoot = await roots('guard-state-');
  const scratchRoot = path.join(await roots('guard-scratch-'), 'scratch');
  await mkdir(scratchRoot, { recursive: true });
  const manifest: RunWorkloadManifest = {
    stateRoot,
    admissionId: GUARD_ADMISSION_ID,
    unit: GUARD_UNIT,
    scratchRoot,
    scratchMb: 1,
    payload: {
      executable: '/bin/true',
      args: [],
      cwd: stateRoot,
      env: {},
      envPolicy: 'declared-only',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      maxStdinBytes: 1024,
      killGraceMs: 100,
      cleanupTimeoutMs: 1000,
    },
    ...overrides,
  };
  const entry: RunAdmission = {
    admissionId: GUARD_ADMISSION_ID,
    pid: process.pid,
    label: 'guard-fixture',
    admittedAt: new Date().toISOString(),
    process: await ownProcessInstance(),
    workload: { unit: GUARD_UNIT, manager: 'system', phase: 'pending' },
  };
  const world = { stateRoot, scratchRoot, manifest, entry };
  await seedAdmission(world);
  return world;
}

/** Writes `world.entry` as the only admission of the registry. */
export async function seedAdmission(world: GuardWorld): Promise<void> {
  await writeRunAdmissions(world.stateRoot, [world.entry]);
}

/** Every admission of the registry as the guard left it. */
export async function storedAdmissions(world: GuardWorld): Promise<RunAdmission[]> {
  return (await readRunAdmissions(world.stateRoot)).admissions;
}

/** The registry entry of the manifest as the guard left it. */
export async function persistedEntry(world: GuardWorld): Promise<RunAdmission> {
  const registry = await readRunAdmissions(world.stateRoot);
  const entry = registry.admissions.find(
    (item) => item.admissionId === GUARD_ADMISSION_ID,
  );
  if (!entry) throw new Error('test-admission-missing');
  return entry;
}
