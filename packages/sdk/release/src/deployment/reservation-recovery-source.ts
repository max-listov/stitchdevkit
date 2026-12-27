import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { resolveIssuedPortForProcess } from '../contract/environment.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { isScopedPortVariableKey } from '../contract/port-variable.ts';
import { getReleaseProcesses, type ReleaseProject } from '../contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { resolveCurrentVerificationOptions } from '../engine/current-verification.ts';
import { readReleasePassportAtSha } from '../engine/declared-placements.ts';
import { createReleaseLayout } from '../engine/layout.ts';
import { readReleaseMetadata } from '../engine/metadata.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { readReleasePrivateEnvironment } from '../engine/release-binding.ts';
import { validateSuccessfulProcessActivation } from '../process/process-activation.ts';
import type { ReleaseProcessBinding } from '../process/process-binding.ts';
import { RELEASE_PASSPORT_FILE } from '../release/passport-read.ts';
import { digestReservationBytes } from './reservation-recovery-journal.ts';
import { readDeploymentRootRegistry } from './roots.ts';

/**
 * The port each name the deployment reads holds in the serving release.
 *
 * Neither the declaration nor the passport names a port: the node issued one, and the serving
 * release was sealed with it. That sealed port, which the live process is then held to, is what a
 * disproven allocation is corrected to. Two processes of one name sealed with two ports are refused.
 */
function sealedPortsByVariable(
  project: ReleaseProject,
  bindings: Readonly<Record<string, ReleaseProcessBinding>>,
): Map<string, number> {
  const ports = new Map<string, number>();
  const marker = 'declared-name';
  for (const name of project.environmentNames?.ports ?? []) {
    const variable = isScopedPortVariableKey(name)
      ? name.slice(name.indexOf(':') + 1)
      : name;
    for (const processDeclaration of getReleaseProcesses(project)) {
      if (!processDeclaration.portEnv.includes(variable)) continue;
      const reads = resolveIssuedPortForProcess(
        project,
        processDeclaration.name,
        variable,
        {
          [name]: marker,
        },
      );
      if (reads !== marker) continue;
      const sealed = bindings[processDeclaration.name]?.releaseEnvironment?.[variable];
      if (sealed === undefined) continue;
      const port = Number(sealed);
      const earlier = ports.get(name);
      if (earlier !== undefined && earlier !== port)
        throw new Error(`reservation-recovery-sealed-port-mismatch: ${name}`);
      ports.set(name, port);
    }
  }
  return ports;
}

/** Read-only proof of the serving release's sealed ports and live placement, including mixed bindings. */
export async function readReservationRecoverySource(options: ReleaseOptions) {
  const stateRoot = options.nodeStateRoot;
  const identity = resolveReleaseObservationIdentity(options.project);
  if (!stateRoot || !identity)
    throw new Error('reservation-recovery-node-identity-required');
  // Reuse authority checks; this never publishes a manifest or verifies a database.
  await resolveCurrentVerificationOptions(
    options.project,
    options.sha,
    'supervisor',
    undefined,
    { nodeStateRoot: stateRoot, nodeProfileFile: options.nodeProfileFile },
  );
  const layout = createReleaseLayout(options);
  const roots = await readDeploymentRootRegistry(stateRoot);
  const owned = roots.deployments.filter(
    (entry) => canonicalJson(entry.identity) === canonicalJson(identity),
  );
  if (
    owned.length !== 1 ||
    owned[0]?.runtimeRoot !== layout.runtimeRoot ||
    roots.deployments.some(
      (entry) =>
        entry.runtimeRoot === layout.runtimeRoot &&
        canonicalJson(entry.identity) !== canonicalJson(identity),
    )
  )
    throw new Error('reservation-recovery-runtime-ownership-mismatch');
  const head = await runStageCommand({
    command: 'git',
    args: ['rev-parse', 'HEAD'],
    cwd: layout.releaseRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  if (head.stdout.trim() !== options.sha)
    throw new Error('reservation-recovery-serving-commit-mismatch');
  const passport = await readReleasePassportAtSha({
    repositoryRoot: layout.repositoryRoot,
    sha: options.sha,
  });
  const file = path.join(layout.releaseRoot, RELEASE_PASSPORT_FILE);
  if (!(await lstat(file)).isFile())
    throw new Error('reservation-recovery-serving-passport-unreadable');
  const source = await readFile(file, 'utf8');
  if (
    canonicalDigest(JSON.parse(source)) !== canonicalDigest(JSON.parse(passport.source))
  )
    throw new Error('reservation-recovery-serving-declaration-mismatch');
  const environment = await readReleasePrivateEnvironment(options);
  const metadata = await readReleaseMetadata(layout);
  const activation = metadata.processActivation;
  if (
    metadata.sha !== options.sha ||
    !metadata.activatedAt ||
    !activation ||
    metadata.processActivationIntent
  )
    throw new Error('reservation-recovery-serving-activation-unproven');
  validateSuccessfulProcessActivation({
    evidence: activation,
    processOutputs: Object.fromEntries(
      getReleaseProcesses(options.project).map((processDeclaration) => [
        processDeclaration.name,
        [...processDeclaration.outputs].sort(),
      ]),
    ),
    expectedSelectedProcesses: activation.selectedProcesses,
  });
  const ports = sealedPortsByVariable(options.project, activation.bindings);
  if (ports.size === 0) throw new Error('reservation-recovery-sealed-ports-required');
  const issuedPorts = Object.fromEntries(
    [...ports].map(([variable, port]) => [variable, String(port)]),
  );
  const snapshots = await options.project.processSupervisor.inspect({
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    currentLink: layout.currentLink,
    stateRoot: layout.stateRoot,
    issuedPorts,
  });
  for (const processDeclaration of getReleaseProcesses(options.project)) {
    const observed = snapshots[processDeclaration.name];
    const binding = activation.bindings[processDeclaration.name];
    if (
      !observed ||
      !binding ||
      observed.pid <= 0 ||
      observed.status !== 'online' ||
      !observed.definitionCanonical ||
      observed.releaseSha !== binding.sha ||
      path.resolve(observed.releaseRoot) !== path.resolve(binding.releaseRoot) ||
      (observed.releaseEnvironment !== undefined &&
        (observed.releaseEnvironment.DEVKIT_RELEASE_SHA !== binding.sha ||
          observed.releaseEnvironment.DEVKIT_RELEASE_ROOT !== binding.releaseRoot ||
          observed.releaseEnvironment.DEVKIT_RELEASE_STATE_ROOT !== layout.stateRoot))
    )
      throw new Error(
        `reservation-recovery-serving-process-mismatch: ${processDeclaration.name}`,
      );
    for (const variable of processDeclaration.portEnv) {
      const port = resolveIssuedPortForProcess(
        options.project,
        processDeclaration.name,
        variable,
        issuedPorts,
      );
      const sealed = binding.releaseEnvironment?.[variable];
      if (port !== undefined && sealed !== undefined && sealed !== port)
        throw new Error(`reservation-recovery-sealed-port-mismatch: ${variable}`);
      if (port === undefined) continue;
      const live = observed.releaseEnvironment?.[variable];
      if (live !== undefined) {
        if (live !== port)
          throw new Error(`reservation-recovery-serving-port-mismatch: ${variable}`);
      } else if (environment[variable] !== port) {
        throw new Error(`reservation-recovery-serving-environment-mismatch: ${variable}`);
      }
    }
  }
  const declarationDigest = canonicalDigest({
    identity,
    repositoryId: passport.repositoryId,
    passport: JSON.parse(passport.source),
    ports: Object.fromEntries(ports),
  });
  return {
    identity,
    runtimeRoot: layout.runtimeRoot,
    repositoryId: passport.repositoryId,
    declarationDigest,
    ports,
    fence: canonicalDigest({
      declarationDigest,
      roots,
      metadata,
      environmentDigest: digestReservationBytes(
        await readFile(layout.environmentFile, 'utf8'),
      ),
      snapshots,
    }),
  };
}
