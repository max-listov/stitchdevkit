import { constants } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  accessToolsPackage,
  DEPLOYMENT_ACCESS_TOOLS,
} from '../engine/deployment-access.ts';
import { FirstHostPrepareResultSchema } from '../node/first-host-prepare.ts';
import { prepareFirstHostUnderLock } from '../node/first-host-prepare-locked.ts';
import {
  auditFirstHostRuntimeLayout,
  type FirstHostRuntimeLayoutAudit,
  formatLegacyRuntimeLayoutConflict,
} from '../node/first-host-runtime-layout.ts';
import { readProductReleaseRegistry } from '../product/product-release-registry.ts';
import { gitVersionCheck, readGitVersionOutput } from '../system/git-version.ts';
import {
  type NodeTrafficSwitchAnswer,
  observeNodeTrafficSwitch,
} from '../traffic-switch/node-answer.ts';
import { trafficSwitchNodeLayout } from '../traffic-switch/node-layout.ts';
import { trafficSwitchCheck } from './managed-application-first-host-switch.ts';
import type { BoundManagedApplicationRelease } from './managed-application-release.ts';

const CheckStatusSchema = z.enum(['ready', 'missing', 'conflicting']);

const ManagedApplicationFirstHostCheckSchema = z.strictObject({
  id: z.enum([
    'environment-file',
    'repository',
    'runtime-root',
    'state-root',
    'executables',
    'git-version',
    'supervisor-binding',
    'product-release-registry',
    'traffic-switch',
  ]),
  status: CheckStatusSchema,
  detail: z.string().min(1),
  remediation: z.string().min(1).nullable(),
});

const ManagedApplicationFirstHostReadinessSchema = z.strictObject({
  schema: z.literal('managed-application-first-host-readiness/v2'),
  applicationId: z.string().regex(/^[a-z0-9-]+$/),
  status: CheckStatusSchema,
  checkedAt: UtcInstantSchema,
  checks: z.array(ManagedApplicationFirstHostCheckSchema).min(7),
  preparation: FirstHostPrepareResultSchema.optional(),
});

type ManagedApplicationFirstHostCheck = z.infer<
  typeof ManagedApplicationFirstHostCheckSchema
>;
type ManagedApplicationFirstHostReadiness = z.infer<
  typeof ManagedApplicationFirstHostReadinessSchema
>;

interface PathObservation {
  kind: 'missing' | 'file' | 'directory' | 'other';
  symbolicLink: boolean;
}

export interface ManagedApplicationFirstHostDriver {
  observePath(target: string): Promise<PathObservation>;
  executable(name: string): Promise<boolean>;
  bareRepository(repositoryRoot: string): Promise<'bare' | 'not-bare' | 'unavailable'>;
  gitVersion?: () => Promise<string | null>;
  productReleaseRegistry?: (
    registryFile: string,
  ) => Promise<
    { status: 'ok'; publications: number } | { status: 'unknown'; reason: string }
  >;
  /** The node's traffic switch; a node without one when absent. */
  trafficSwitch?: () => Promise<NodeTrafficSwitchAnswer>;
  /** Inspect existing `<runtimeRoot>` for legacy `current` / non-DevKit `releases/` entries. */
  runtimeLayout?: (runtimeRoot: string) => Promise<FirstHostRuntimeLayoutAudit>;
}

async function observePath(target: string): Promise<PathObservation> {
  try {
    const metadata = await lstat(target);
    return {
      kind: metadata.isFile() ? 'file' : metadata.isDirectory() ? 'directory' : 'other',
      symbolicLink: metadata.isSymbolicLink(),
    };
  } catch (error) {
    if (isMissing(error)) {
      return { kind: 'missing', symbolicLink: false };
    }
    throw error;
  }
}

async function executable(name: string): Promise<boolean> {
  if (path.isAbsolute(name)) {
    // tolerates: a path that is not executable for this user; the answer is false.
    try {
      await access(name, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return Bun.which(name) !== null;
}

const BARE_REPOSITORY_PROBE_TIMEOUT_MS = 10_000;
const BARE_REPOSITORY_PROBE_MAX_BYTES = 4_096;

async function bareRepository(
  repositoryRoot: string,
): Promise<'bare' | 'not-bare' | 'unavailable'> {
  try {
    const result = await runFiniteCommand({
      argv: ['git', 'rev-parse', '--is-bare-repository'],
      cwd: repositoryRoot,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: BARE_REPOSITORY_PROBE_MAX_BYTES } },
      timeoutMs: BARE_REPOSITORY_PROBE_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) return 'unavailable';
    return commandText(result, 'stdout', { trim: true, invalid: 'replace' }) === 'true'
      ? 'bare'
      : 'not-bare';
  } catch (error) {
    if (overranCommandBound(error, 'timeout')) return 'unavailable';
    throw error;
  }
}

async function productReleaseRegistryObserver(
  registryFile: string,
): Promise<
  { status: 'ok'; publications: number } | { status: 'unknown'; reason: string }
> {
  const state = await readProductReleaseRegistry(registryFile);
  return state.status === 'ok'
    ? { status: 'ok', publications: state.publications.length }
    : state;
}

function defaultDriver(targetRoot?: string): ManagedApplicationFirstHostDriver {
  return {
    observePath,
    executable,
    bareRepository,
    gitVersion: () => readGitVersionOutput(),
    productReleaseRegistry: productReleaseRegistryObserver,
    trafficSwitch: () =>
      observeNodeTrafficSwitch(
        targetRoot === undefined ? undefined : trafficSwitchNodeLayout({ targetRoot }),
      ),
    runtimeLayout: auditFirstHostRuntimeLayout,
  };
}

function pathCheck(input: {
  id: ManagedApplicationFirstHostCheck['id'];
  observation: PathObservation;
  expected: 'file' | 'directory';
  readyDetail: string;
  missingDetail: string;
  missingRemediation: string;
}): ManagedApplicationFirstHostCheck {
  if (input.observation.kind === 'missing') {
    return {
      id: input.id,
      status: 'missing',
      detail: input.missingDetail,
      remediation: input.missingRemediation,
    };
  }
  if (input.observation.kind !== input.expected || input.observation.symbolicLink) {
    return {
      id: input.id,
      status: 'conflicting',
      detail: `${input.id} exists with an unsafe or unexpected filesystem type`,
      remediation: `Replace the declared ${input.id} with one non-symlink ${input.expected} before release`,
    };
  }
  return {
    id: input.id,
    status: 'ready',
    detail: input.readyDetail,
    remediation: null,
  };
}

function declaredExecutables(release: BoundManagedApplicationRelease): string[] {
  const commands = release.project.componentCommands;
  const values = [
    'bun',
    'git',
    release.project.commands.gates.executable,
    release.project.commands.install.executable,
    release.project.commands.build.executable,
    ...(release.project.commands.postBuild
      ? [release.project.commands.postBuild.executable]
      : []),
    ...(release.project.commands.generate
      ? [release.project.commands.generate.executable]
      : []),
    ...(release.project.commands.preflight
      ? [release.project.commands.preflight.executable]
      : []),
    ...Object.values(commands?.gates ?? {}).map((command) => command.executable),
    ...Object.values(commands?.builds ?? {}).map((command) => command.executable),
    'systemctl',
    ...DEPLOYMENT_ACCESS_TOOLS,
    ...(release.declaration.runtime.launcher !== undefined
      ? [release.declaration.runtime.launcher]
      : []),
  ];
  return [...new Set(values)].sort();
}

async function executableCheck(
  release: BoundManagedApplicationRelease,
  driver: ManagedApplicationFirstHostDriver,
): Promise<ManagedApplicationFirstHostCheck> {
  const required = declaredExecutables(release);
  const observations = await Promise.all(
    required.map(async (name) => ({ name, available: await driver.executable(name) })),
  );
  const missing = observations
    .filter((value) => !value.available)
    .map((value) => value.name);
  if (missing.length > 0) {
    return {
      id: 'executables',
      status: 'missing',
      detail: `Required executables are unavailable: ${missing.join(', ')}`,
      remediation: `Install the declared executables and expose non-absolute names through the bounded system PATH: ${missing.join(', ')}${accessToolsPackage(missing)}`,
    };
  }
  return {
    id: 'executables',
    status: 'ready',
    detail: `All ${required.length} declared executables are available`,
    remediation: null,
  };
}

function supervisorCheck(
  release: BoundManagedApplicationRelease,
): ManagedApplicationFirstHostCheck {
  const runtime = release.declaration.runtime;
  const bindings = release.project.processSupervisor.runtimeBindings;
  const allSystemdTargets = (release.project.runtimeManifest?.targets ?? []).filter(
    (target) => target.kind === 'systemd',
  );
  /* A scheduled role is bound by its schedule, not by a process. */
  const systemdTargets = allSystemdTargets.filter(
    (target) => target.lifecycle !== 'scheduled',
  );
  const scheduledTargets = allSystemdTargets.filter(
    (target) => target.lifecycle === 'scheduled',
  );
  const targetByProcess = new Map(
    systemdTargets
      .filter((target) => target.operator?.process !== undefined)
      .map((target) => [target.operator?.process ?? '', target]),
  );
  const processes = release.project.processes;
  const valid =
    release.project.processSupervisor.id === 'systemd' &&
    bindings?.kind === 'systemd' &&
    processes.length > 0 &&
    systemdTargets.length === processes.length &&
    scheduledTargets.every((target) =>
      Object.values(bindings.schedules ?? {}).some(
        (binding) => binding.unit === target.unit,
      ),
    ) &&
    processes.every((process) => {
      const target = targetByProcess.get(process.name);
      const binding = bindings.processes[process.name];
      if (!target || !binding || binding.boot === undefined) return false;
      if (binding.unit !== target.unit) return false;
      if (
        release.declaration.roles.length === 0 &&
        runtime.unit !== undefined &&
        binding.unit !== runtime.unit
      )
        return false;
      return true;
    });
  const units = allSystemdTargets.map((target) => target.unit);
  return valid
    ? {
        id: 'supervisor-binding',
        status: 'ready',
        detail:
          units.length === 1
            ? `Managed systemd binding is revision-bound to ${units[0]}`
            : `Managed systemd bindings are revision-bound to ${units.join(', ')}`,
        remediation: null,
      }
    : {
        id: 'supervisor-binding',
        status: 'conflicting',
        detail: 'Declared runtime mode and process supervisor binding disagree',
        remediation: 'Regenerate the release through defineManagedApplicationRelease',
      };
}

async function productRegistryCheck(
  registryFile: string,
  driver: ManagedApplicationFirstHostDriver,
): Promise<ManagedApplicationFirstHostCheck> {
  const observation = await driver.observePath(registryFile);
  if (observation.kind === 'missing') {
    return {
      id: 'product-release-registry',
      status: 'missing',
      detail: `Product release registry is missing at ${registryFile}`,
      remediation: `Run \`first-host --prepare\` on this node to create ${registryFile} (empty product-release-registry/v1 JSON)`,
    };
  }
  if (observation.kind !== 'file' || observation.symbolicLink) {
    return {
      id: 'product-release-registry',
      status: 'conflicting',
      detail: `Product release registry at ${registryFile} is not a regular non-symlink file`,
      remediation: `Replace ${registryFile} with a valid product-release-registry/v1 file or remove it and run \`first-host --prepare\``,
    };
  }
  const inspect = driver.productReleaseRegistry ?? productReleaseRegistryObserver;
  const registry = await inspect(registryFile);
  if (registry.status === 'unknown') {
    return {
      id: 'product-release-registry',
      status: 'conflicting',
      detail: `Product release registry at ${registryFile} is invalid: ${registry.reason}`,
      remediation: `Repair ${registryFile} as a valid product-release-registry/v1 document`,
    };
  }
  return {
    id: 'product-release-registry',
    status: 'ready',
    detail: `Product release registry at ${registryFile} is valid (${registry.publications} publication(s))`,
    remediation: null,
  };
}

export async function inspectManagedApplicationFirstHost(input: {
  release: BoundManagedApplicationRelease;
  driver?: ManagedApplicationFirstHostDriver;
  targetRoot?: string;
  now?: () => Date;
}): Promise<ManagedApplicationFirstHostReadiness> {
  const driver = input.driver ?? defaultDriver(input.targetRoot);
  const project = input.release.project;
  const stateRoot = path.join(releaseRuntimeRoot(project), 'state');
  const [environment, repository, runtimeRoot, state, executables, gitVersion] =
    await Promise.all([
      driver.observePath(project.environmentFile),
      driver.observePath(project.repositoryRoot),
      driver.observePath(releaseRuntimeRoot(project)),
      driver.observePath(stateRoot),
      executableCheck(input.release, driver),
      gitVersionCheck({
        hasGit: () => driver.executable('git'),
        ...(driver.gitVersion ? { readVersion: driver.gitVersion } : {}),
      }),
    ]);
  const repositoryCheck = pathCheck({
    id: 'repository',
    observation: repository,
    expected: 'directory',
    readyDetail: 'Declared repository root exists',
    missingDetail: 'Trusted bare repository is missing',
    missingRemediation: `Run \`first-host --prepare\` on this node (or create the bare production repository at ${project.repositoryRoot})`,
  });
  if (repositoryCheck.status === 'ready') {
    const bare = await driver.bareRepository(project.repositoryRoot);
    if (bare !== 'bare') {
      repositoryCheck.status = 'conflicting';
      repositoryCheck.detail =
        bare === 'not-bare'
          ? 'Declared production repository is not bare'
          : 'Declared production repository cannot be inspected by git';
      repositoryCheck.remediation =
        'Replace it with the trusted bare release origin before transport';
    } else {
      repositoryCheck.detail = 'Trusted bare production repository is readable';
    }
  }
  const runtimeRootPath = releaseRuntimeRoot(project);
  const runtimeRootCheck = pathCheck({
    id: 'runtime-root',
    observation: runtimeRoot,
    expected: 'directory',
    readyDetail: 'Persistent runtime root is present',
    missingDetail: 'Persistent runtime root is missing',
    missingRemediation: `Run \`first-host --prepare\` or provision the declared runtime directory at ${runtimeRootPath}`,
  });
  if (runtimeRootCheck.status === 'ready' && driver.runtimeLayout) {
    const audit = await driver.runtimeLayout(runtimeRootPath);
    if (audit.issues.length > 0) {
      const conflict = formatLegacyRuntimeLayoutConflict(runtimeRootPath, audit.issues);
      runtimeRootCheck.status = 'conflicting';
      runtimeRootCheck.detail = conflict.detail;
      runtimeRootCheck.remediation = conflict.remediation;
    }
  }
  const productRegistry = project.productRelease
    ? await productRegistryCheck(project.productRelease.registryFile, driver)
    : null;
  /* A driver that says nothing of a switch describes a node without one. */
  const trafficSwitch = await trafficSwitchCheck(
    input.release,
    driver.trafficSwitch ?? (async () => ({ status: 'undeclared' })),
    input.targetRoot,
  );
  const checks = [
    pathCheck({
      id: 'environment-file',
      observation: environment,
      expected: 'file',
      readyDetail: 'Declared production environment file is present',
      missingDetail: 'Declared production environment file is missing',
      missingRemediation: `Provision the root-owned environment file at ${project.environmentFile}`,
    }),
    repositoryCheck,
    runtimeRootCheck,
    pathCheck({
      id: 'state-root',
      observation: state,
      expected: 'directory',
      readyDetail: 'Persistent release state root is present',
      missingDetail: 'Persistent release state root is missing',
      missingRemediation: `Run \`first-host --prepare\` or provision the release state directory at ${stateRoot}`,
    }),
    executables,
    gitVersion,
    supervisorCheck(input.release),
    ...(productRegistry ? [productRegistry] : []),
    ...(trafficSwitch ? [trafficSwitch] : []),
  ];
  const status = checks.some((check) => check.status === 'conflicting')
    ? 'conflicting'
    : checks.some((check) => check.status === 'missing')
      ? 'missing'
      : 'ready';
  return ManagedApplicationFirstHostReadinessSchema.parse({
    schema: 'managed-application-first-host-readiness/v2',
    applicationId: input.release.declaration.id,
    status,
    checkedAt: (input.now ?? (() => new Date()))().toISOString(),
    checks,
  });
}

export async function runManagedApplicationFirstHostCommand(input: {
  release: BoundManagedApplicationRelease;
  args?: string[];
  driver?: ManagedApplicationFirstHostDriver;
  targetRoot?: string;
  now?: () => Date;
  write?: (line: string) => void;
}): Promise<ManagedApplicationFirstHostReadiness> {
  const args = input.args ?? [];
  const prepare = args.length === 1 && args[0] === '--prepare';
  if (args.length > 0 && !prepare) {
    throw new Error(
      'managed application first-host command accepts no paths or commands (only optional --prepare)',
    );
  }
  const preparation = prepare
    ? await prepareFirstHostUnderLock({
        project: input.release.project,
        ...(input.driver?.gitVersion ? { gitVersion: input.driver.gitVersion } : {}),
      })
    : undefined;
  const inspected = await inspectManagedApplicationFirstHost(input);
  const result = preparation
    ? ManagedApplicationFirstHostReadinessSchema.parse({ ...inspected, preparation })
    : inspected;
  (input.write ?? console.log)(JSON.stringify(result));
  return result;
}
