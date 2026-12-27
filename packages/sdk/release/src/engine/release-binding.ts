import { readdir, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { RELEASE_GATE_HANDOFF_DIR_ENV } from '../../../src/release-gate-handoff.ts';
import type {
  ReleaseDatabaseCapability,
  ReleaseDatabaseInspectionContext,
} from '../contract/database-adapters.ts';
import type {
  PrivateRuntimeEnvironment,
  ReleaseBinding,
} from '../contract/environment.ts';
import {
  candidateGateHandoffDirectoryFor,
  getReleaseEnvironment,
} from '../contract/environment.ts';
import { readPrivateRuntimeEnvironment } from './env.ts';
import { gateStateEnvironment } from './gate-state.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';

/**
 * Where this release is and what the node issued it — assembled once.
 * Optional issued bindings belong here so every stage preserves the same deployment identity.
 */
export function releaseBindingFor(
  options: ReleaseOptions,
  releaseRoot?: string,
): ReleaseBinding {
  const layout = createReleaseLayout(options);
  return {
    sha: options.sha,
    releaseRoot: releaseRoot ?? layout.releaseRoot,
    stateRoot: layout.stateRoot,
    issuedPorts: options.nodeIssuedPorts,
    issuedDatabase: options.nodeIssuedDatabase,
  };
}

/**
 * The deployment's private runtime file, read once by the operation that needs it. A release run
 * reads it in its first runtime stage (`runRuntimeStage`); a recovery or verification outside a run
 * reads it at its own start. Everything after receives the value, never the path.
 */
export function readReleasePrivateEnvironment(
  options: ReleaseOptions,
): Promise<PrivateRuntimeEnvironment> {
  return readPrivateRuntimeEnvironment(createReleaseLayout(options).environmentFile);
}

/**
 * What runtime commands, capabilities and probes run with: the private file under the release
 * binding. Issued bindings override file values, so an issued database replaces the file's.
 * Build and gates use `releaseEnvironmentFor` instead and never see the private values.
 */
export function runtimeEnvironmentFor(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  releaseRoot?: string,
): Readonly<Record<string, string>> {
  return Object.freeze({
    ...privateEnvironment,
    ...releaseEnvironmentFor(options, releaseRoot),
  });
}

/**
 * What a database adapter is told: where the release is, and which database it reaches. The root
 * and the values come from one binding over one private snapshot, so an adapter cannot be pointed
 * at one deployment's files and another's data.
 */
export function databaseInspectionContextFor(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
  releaseRoot?: string,
): ReleaseDatabaseInspectionContext {
  const binding = releaseBindingFor(options, releaseRoot);
  return Object.freeze({
    releaseRoot: binding.releaseRoot,
    environment: runtimeEnvironmentFor(options, privateEnvironment, releaseRoot),
  });
}

/** The database this release touches: the project's, unless it has none or the plan rules it out. */
export function touchedDatabase(
  options: ReleaseOptions,
): ReleaseDatabaseCapability | null {
  const { database } = options.project;
  return database && options.plan?.databaseImpact !== false ? database : null;
}

/**
 * Where the gates a release runs on its candidate keep their state: one directory per candidate,
 * outside the tree the release ships and outside the state the deployment serves from.
 */
export function candidateGateStateRoot(options: ReleaseOptions): string {
  return path.join(
    createReleaseLayout(options).runtimeRoot,
    'candidate-state',
    options.sha,
  );
}

/**
 * Where a candidate's database gates place build artifacts to hand to the processes starting for
 * the same revision, kept apart from `candidate-state` so gate scratch stays unreadable to units.
 */
export function candidateGateHandoffRoot(options: ReleaseOptions): string {
  return candidateGateHandoffDirectoryFor(
    createReleaseLayout(options).runtimeRoot,
    options.sha,
  );
}

/**
 * Prepares a clean revision-bound handoff directory for `database-gates`, sweeping any prior
 * candidate's or prior attempt's handoff entries before creating the new directory.
 */
async function prepareCandidateGateHandoff(options: ReleaseOptions): Promise<string> {
  const handoffRoot = candidateGateHandoffRoot(options);
  const candidates = path.dirname(handoffRoot);
  // tolerates: a directory not made yet holds no previous handoff entries.
  for (const entry of await readdir(candidates).catch((): string[] => []))
    await rm(path.join(candidates, entry), { recursive: true, force: true });
  await mkdirExactMode(candidates, { mode: 0o750, recursive: true });
  await mkdirExactMode(handoffRoot, { mode: 0o750, recursive: true });
  return handoffRoot;
}

/** Removes the verified release's candidate gate handoff directory and its parent when empty. */
export async function removeCandidateGateHandoff(options: ReleaseOptions): Promise<void> {
  const handoffRoot = candidateGateHandoffRoot(options);
  await rm(handoffRoot, { recursive: true, force: true });
  // tolerates: another candidate's handoff root, or none at all, leaves the parent as it is.
  await rmdir(path.dirname(handoffRoot)).catch(() => undefined);
}

/** Environment override binding `DEVKIT_RELEASE_GATE_HANDOFF_DIR` for database gates. */
export async function databaseGateHandoffEnvironmentFor(
  options: ReleaseOptions,
): Promise<Record<string, string>> {
  return {
    [RELEASE_GATE_HANDOFF_DIR_ENV]: await prepareCandidateGateHandoff(options),
  };
}

/**
 * The environment of a candidate's gates and its generate: the release's bindings with the
 * candidate's own state root wherever state is named (`gateStateEnvironment`). The gates used to get the deployment's state root, so a test that
 * kept a spool under it wrote into the state the serving release reads. A test that ignored it
 * wrote into the tree instead. The root of another candidate is removed when this one is made.
 */
export async function gateEnvironmentFor(
  options: ReleaseOptions,
  releaseRoot?: string,
): Promise<Record<string, string>> {
  const stateRoot = candidateGateStateRoot(options);
  const candidates = path.dirname(stateRoot);
  // tolerates: a directory not made yet holds no other candidate's state.
  for (const entry of await readdir(candidates).catch((): string[] => []))
    if (entry !== options.sha)
      await rm(path.join(candidates, entry), { recursive: true, force: true });
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  const binding = releaseBindingFor(options, releaseRoot);
  return {
    ...getReleaseEnvironment(options.project, binding),
    ...gateStateEnvironment({
      project: options.project,
      stateRoot,
      deploymentStateRoot: binding.stateRoot,
    }),
  };
}

/**
 * Remove the root a verified release's gates kept their state under, and `candidate-state` with it
 * when nothing else is left there. Its gates have ended and the serving release reads nothing from
 * it, yet it used to stand beside `releases/` and `state/` until the next release, looking like
 * state. A release that failed keeps it for whoever reads why (`describeCandidateGateState`).
 */
export async function removeCandidateGateState(options: ReleaseOptions): Promise<void> {
  const stateRoot = candidateGateStateRoot(options);
  await rm(stateRoot, { recursive: true, force: true });
  // tolerates: another candidate's root, or none at all, leaves the directory as it is.
  await rmdir(path.dirname(stateRoot)).catch(() => undefined);
}

/** The line a failed release owes about its gates' state root, or null when it holds nothing. */
export async function describeCandidateGateState(
  options: ReleaseOptions,
): Promise<string | null> {
  const stateRoot = candidateGateStateRoot(options);
  // tolerates: a release that failed before its gates made no root.
  const entries = await readdir(stateRoot).catch((): string[] | null => null);
  if (entries === null) return null;
  return `→ the gates of this candidate kept their state at ${stateRoot} (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}); it stays for review until the next release`;
}

/** Release/issued bindings without the private runtime file, for install, build and runtime commands. */
export function releaseEnvironmentFor(
  options: ReleaseOptions,
  releaseRoot?: string,
): Record<string, string> {
  return getReleaseEnvironment(options.project, releaseBindingFor(options, releaseRoot));
}
