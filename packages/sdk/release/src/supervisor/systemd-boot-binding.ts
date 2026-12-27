import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { roleAddressEnvironment } from '../app/role-addresses.ts';
import type { SystemdRuntimeProcessBinding } from '../contract/adapters.ts';
import { addressBootProbe, type ManagedBootProbe } from '../contract/boot-probe.ts';
import { getReleaseProcessBindingEnvironment } from '../contract/environment.ts';
import type {
  ManagedApplicationRuntimeDeclaration,
  ManagedApplicationShutdownBudget,
} from '../contract/managed-application-runtime.ts';
import type { ManagedLogLifecycle } from '../contract/managed-log-lifecycle.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  type RuntimeOperatorLog,
  RuntimeOperatorLogSchema,
} from '../contract/runtime-manifest.ts';
import { renderSuccessExitStatus } from '../contract/success-exit-codes.ts';
import type { SystemdManagedPolicy } from '../contract/systemd-policy.ts';
import { resolveProcessWireServices } from '../contract/wire-kit.ts';
import { resolveProjectDeploymentStart } from '../deployment/profile.ts';
import { renderUnitWireServices } from '../node/service/systemd-wire-services.ts';
import { TRAFFIC_SWITCH_ADDRESS_ENV } from '../traffic-switch/node-layout.ts';
import { type NamedLauncher, namedLauncher, renderExecStart } from './named-launcher.ts';
import { systemdNodeAccess } from './systemd-node-access.ts';
import { renderServiceConfinement } from './systemd-service-confinement.ts';
import { standbyBindingName, standbySystemdUnit } from './systemd-standby-names.ts';
import {
  renderRestartDirectives,
  renderServiceStartDirectives,
} from './systemd-unit-lifecycle.ts';
import {
  assertSingleLine,
  encodeEnvironment,
  encodeScalar,
  encodeSystemdAbsolutePath,
} from './systemd-unit-values.ts';
export const SYSTEMD_UNIT_ARTIFACT_DIRECTORY = '.release/systemd';
export const DEFAULT_SYSTEMD_STOP_TIMEOUT_MS = 30_000;
const MANAGED_APPLICATION_SHUTDOWN_SAFETY_MARGIN_MS = 5_000;
/** How a unit declared without a policy comes back: always, after 2s, with the default backoff. */
const UNPOLICED_RESTART = { condition: 'always', delayMs: 2_000 } satisfies Pick<
  SystemdManagedPolicy['restart'],
  'condition' | 'delayMs'
>;

export function managedApplicationSystemdStopTimeoutMs(
  shutdown: ManagedApplicationShutdownBudget,
): number {
  const timeoutMs =
    shutdown.gracePeriodMs +
    shutdown.forceTimeoutMs +
    MANAGED_APPLICATION_SHUTDOWN_SAFETY_MARGIN_MS;
  if (!Number.isSafeInteger(timeoutMs)) {
    throw new Error('Managed application shutdown budget exceeds a safe integer');
  }
  return timeoutMs;
}

function systemdStopTimeoutMs(
  declaration: ManagedApplicationRuntimeDeclaration | undefined,
  processName: string,
  declared?: number,
): number {
  /*
   * An explicit per-unit / per-role stop window wins over the application-wide shutdown budget
   * so long-draining workers can declare a larger boundary than lightweight web roles.
   */
  if (declared !== undefined) return declared;
  /*
   * Otherwise every role of a managed application drains under the application's shutdown budget:
   * matched against the first role alone, a second role's unit stopped under systemd's default.
   */
  if (
    declaration &&
    (declaration.processName === processName ||
      declaration.roles.some((role) => role.processName === processName))
  ) {
    return managedApplicationSystemdStopTimeoutMs(declaration.shutdown);
  }
  return DEFAULT_SYSTEMD_STOP_TIMEOUT_MS;
}

/**
 * The one place that decides where a revision-bound unit sends its output.
 *
 * Both streams go to the combined file, and the operator declaration below is
 * computed from the same value, because two statements of one fact are free to
 * disagree and this pair did: the unit appended to `out.log` while the manifest
 * declared `journal`, so the slice read the journal and returned nothing but
 * systemd's own four lines about the service.
 *
 * Both streams rather than one, because the alternative is a slice that shows
 * an application living and never shows it dying: stdout carries the heartbeat,
 * stderr carries the stack trace, and an operator who can see only the first is
 * left exactly where this started — the process is up, and what it is doing is
 * invisible. `combined` is the field in the contract that means both streams,
 * and until now nothing wrote it.
 */
export function managedUnitLogRelativePath(process: {
  logs: { combined: string };
}): string {
  return process.logs.combined;
}

function managedUnitOperatorLog(process: {
  logs: { combined: string };
}): RuntimeOperatorLog {
  return RuntimeOperatorLogSchema.parse({
    kind: 'file',
    relativePath: managedUnitLogRelativePath(process),
  });
}

/** What a caller has to be told when its declaration names a different source. */
export function describeOperatorLog(log: RuntimeOperatorLog): string {
  return log.kind === 'journal' ? 'journal' : `file:${log.relativePath}`;
}

function bindingEnvironmentFile(stateRoot: string, processName: string): string {
  return path.join(
    stateRoot,
    'runtime',
    'systemd',
    `${encodeURIComponent(processName)}.environment`,
  );
}

interface RevisionBoundSystemdUnit {
  processName: string;
  unit: string;
  artifactRelativePath: string;
  contents: string;
  sha256: string;
  /** The link that gives the process the name of its service; the release writes it beside the unit. */
  named: NamedLauncher | null;
  executable: string;
  cwd: string;
  launcher: string;
  launcherSha256: string | null;
  args: readonly string[];
  environmentFile: string;
  projectEnvironmentFile: string;
  policy: NonNullable<SystemdRuntimeProcessBinding['boot']>['policy'];
  /** Node-owned sockets granted to this unit, as the paths they resolved to. */
  nodeSockets: readonly string[];
  /** Node-owned directories granted to this unit, as the paths they resolved to. */
  nodeDirectories: readonly string[];
  stopTimeoutMs: number;
  probe: ManagedBootProbe;
  /** The source the unit actually writes, in the words the manifest declares. */
  log: RuntimeOperatorLog;
  logLifecycle: ManagedLogLifecycle | null;
  logNamespace: string | null;
  logPolicyContents: string | null;
  logPolicySha256: string | null;
  logPolicyArtifactRelativePath: string | null;
}

export function managedLogNamespace(unit: string): string {
  return `devkit-${sha256Hex(unit).slice(0, 24)}`;
}

function managedJournalPolicyContents(policy: ManagedLogLifecycle): string {
  return `${[
    '[Journal]',
    'Storage=persistent',
    `Compress=${policy.compression ? 'yes' : 'no'}`,
    `SystemMaxUse=${policy.maxUseBytes}`,
    `MaxRetentionSec=${policy.maxRetentionSec}s`,
    `SystemMaxFiles=${policy.retainedGenerations}`,
    '',
  ].join('\n')}`;
}

export function managedJournalPolicyArtifactPath(
  releaseRoot: string,
  unit: string,
): string {
  return path.join(releaseRoot, SYSTEMD_UNIT_ARTIFACT_DIRECTORY, `${unit}.journal.conf`);
}

function assertIdentity(value: string, name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(value)) {
    throw new Error(`systemd ${name} must be an explicit account name`);
  }
  return value;
}

function assertAbsoluteExecutable(value: string): string {
  if (!path.isAbsolute(value) || value.includes('\0') || /\r|\n/.test(value)) {
    throw new Error('systemd launcher must be an absolute executable path');
  }
  return value;
}

export function revisionBoundSystemdUnitArtifactPath(
  releaseRoot: string,
  unit: string,
): string {
  return path.join(releaseRoot, SYSTEMD_UNIT_ARTIFACT_DIRECTORY, unit);
}

function dependencyUnits(
  project: ReleaseProject,
  processName: string,
  dependsOn: readonly string[] | undefined,
): string[] {
  if (!dependsOn?.length) return [];
  const bindings = project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') {
    throw new Error(
      `Systemd process dependencies require systemd runtime bindings: ${processName}`,
    );
  }
  const units = dependsOn.map((dependency) => {
    const unit = bindings.processes[dependency]?.unit;
    if (!unit) {
      throw new Error(
        `Managed systemd dependency binding is missing for ${processName}: ${dependency}`,
      );
    }
    return unit;
  });
  return [...new Set(units)].sort();
}

export function createRevisionBoundSystemdUnit(input: {
  project: ReleaseProject;
  releaseSha: string;
  processName: string;
  binding: SystemdRuntimeProcessBinding;
  /**
   * The ports the node issued, by declared name.
   *
   * They belong in the unit rather than only in the activation call, because
   * the unit is what brings this role back after a reboot. A port that reached
   * the process once and is missing from its unit is a role that comes up on a
   * different port than the registry owns, the first time nobody is watching.
   */
  issuedPorts?: Readonly<Record<string, string>> | undefined;
  /**
   * The standby instance of the role instead of its canonical unit: the same role on the
   * standby ports the node issued, under its own unit name and binding file, with the canonical
   * unit's journal, and never enabled at boot, because it lives only through a release.
   */
  standbyPorts?: Readonly<Record<string, string>> | undefined;
}): RevisionBoundSystemdUnit | null {
  const boot = input.binding.boot;
  const standby = input.standbyPorts !== undefined;
  const unitName = standby ? standbySystemdUnit(input.binding.unit) : input.binding.unit;
  const issuedPorts = standby
    ? { ...(input.issuedPorts ?? {}), ...input.standbyPorts }
    : input.issuedPorts;
  if (!boot) return null;
  const releaseProcess = getReleaseProcesses(input.project).find(
    (candidate) => candidate.name === input.processName,
  );
  if (!releaseProcess) throw new Error(`Unknown release process: ${input.processName}`);
  const target = input.project.runtimeManifest?.targets.find(
    (candidate) => candidate.kind === 'systemd' && candidate.unit === input.binding.unit,
  );
  if (target?.kind !== 'systemd') {
    throw new Error(
      `Managed systemd binding has no runtime target: ${input.processName}`,
    );
  }
  const releaseRoot = path.join(
    releaseRuntimeRoot(input.project),
    'releases',
    input.releaseSha,
  );
  const cwd = path.join(releaseRoot, releaseProcess.cwd);
  /*
   * What this deployment starts, asked of the launcher rather than assembled
   * here. Production and preview run the built bytes under the declared
   * launcher; a development deployment runs the command the repository
   * declared, and systemd needs that to be an absolute path for the same reason
   * the launcher is one — `ExecStart` resolves nothing.
   */
  const start = resolveProjectDeploymentStart({
    project: input.project,
    entrypoint: path.join(releaseRoot, releaseProcess.executable),
    ...(releaseProcess.args ? { args: releaseProcess.args } : {}),
  });
  const resolvedLauncher = boot.launcher ?? input.project.nodeRuntimeLauncher?.executable;
  if (!start.declaredCommand && !resolvedLauncher) {
    throw new Error(
      `node-runtime-launcher-unresolved: systemd unit ${unitName} omits launcher and project has no resolved nodeRuntimeLauncher`,
    );
  }
  const launcherSha256 =
    !start.declaredCommand &&
    boot.launcher === undefined &&
    input.project.nodeRuntimeLauncher?.sha256
      ? input.project.nodeRuntimeLauncher.sha256
      : null;
  const argv = start.declaredCommand
    ? [assertAbsoluteExecutable(start.executable), ...start.args]
    : [
        assertAbsoluteExecutable(resolvedLauncher ?? ''),
        ...(boot.launcherArgs ?? []),
        start.executable,
        ...(boot.args ?? []),
        ...start.args,
      ];
  for (const argument of argv) assertSingleLine(argument, 'ExecStart argument');
  /* A declared command may be a script, which would read the link as its own path. */
  const named = start.declaredCommand
    ? null
    : namedLauncher(
        path.join(releaseRoot, SYSTEMD_UNIT_ARTIFACT_DIRECTORY),
        unitName,
        argv[0] ?? '',
      );
  const environmentFile = bindingEnvironmentFile(
    path.join(releaseRuntimeRoot(input.project), 'state'),
    standby ? standbyBindingName(input.processName) : input.processName,
  );
  const releaseEnvironment = getReleaseProcessBindingEnvironment(
    input.project,
    input.processName,
    {
      sha: input.releaseSha,
      releaseRoot,
      stateRoot: path.join(releaseRuntimeRoot(input.project), 'state'),
      ...(issuedPorts ? { issuedPorts } : {}),
    },
  );
  const environment: Array<[string, string]> = Object.entries(releaseEnvironment).filter(
    ([name]) =>
      releaseProcess.stateRootEnv.includes(name) ||
      Object.hasOwn(releaseProcess.statePathsEnv, name) ||
      Object.hasOwn(releaseProcess.environment ?? {}, name) ||
      releaseProcess.portEnv.includes(name) ||
      name.startsWith('DEVKIT_RELEASE_'),
  );
  /* A value the project sets under the same name is the project's word, and it stays. */
  for (const [name, value] of Object.entries(
    roleAddressEnvironment(target.id, input.project.nodeRoleAddresses ?? {}),
  ))
    if (!Object.hasOwn(releaseEnvironment, name)) environment.push([name, value]);
  if (input.project.nodeTrafficSwitchAddress !== undefined) {
    environment.push([
      TRAFFIC_SWITCH_ADDRESS_ENV,
      input.project.nodeTrafficSwitchAddress,
    ]);
  }
  environment.sort(([left], [right]) => left.localeCompare(right));
  /*
   * AF_UNIX connect is governed by DAC, independently of a read-only mount.
   * Socket inodes must not become bind mounts: a producer may create or replace them later.
   * A declared
   * capability the node cannot answer is refused here rather than left to fail
   * inside the sandbox, where it looks like a defect in the application.
   */
  const access = systemdNodeAccess(input.project, boot);
  const wire = renderUnitWireServices({
    unit: unitName,
    releaseRoot,
    services: resolveProcessWireServices(
      { releaseRoot },
      { ...releaseProcess, wireServices: boot.wireServices ?? [] },
    ),
  });
  const logLifecycle = boot.logLifecycle ?? null;
  const logNamespace = logLifecycle ? managedLogNamespace(input.binding.unit) : null;
  const log = logNamespace
    ? RuntimeOperatorLogSchema.parse({ kind: 'journal', namespace: logNamespace })
    : managedUnitOperatorLog(releaseProcess);
  const logFile = path.join(
    releaseRuntimeRoot(input.project),
    'state',
    managedUnitLogRelativePath(releaseProcess),
  );
  const policy = boot.policy;
  const stopTimeoutMs = systemdStopTimeoutMs(
    input.project.managedApplicationRuntime,
    input.processName,
    boot.stopTimeoutMs,
  );
  const afterUnits = dependencyUnits(
    input.project,
    input.processName,
    releaseProcess.dependsOn,
  );
  const contents = `${[
    '[Unit]',
    `Description=${encodeScalar(`${input.project.id} ${input.processName}${standby ? ' standby' : ''} (${input.releaseSha})`, 'Description')}`,
    'After=network-online.target',
    'Wants=network-online.target',
    ...afterUnits.map((unit) => `After=${unit}`),
    /*
     * Written even when it equals the host default, because inherited is the
     * one thing a revision-bound unit must not be: this pair decides whether a
     * repeated OOM kill is a gap of seconds or a permanent outage, and it used
     * to live in a host file outside the digest.
     */
    ...(policy
      ? [
          `StartLimitIntervalSec=${policy.startLimit.intervalMs}ms`,
          `StartLimitBurst=${policy.startLimit.burst}`,
        ]
      : []),
    '',
    '[Service]',
    /* `ExecStart` is the launcher running the entrypoint itself: the application is the main process. */
    ...renderServiceStartDirectives(boot.handshake, 'main-process'),
    `User=${assertIdentity(boot.user, 'user')}`,
    `Group=${assertIdentity(boot.group, 'group')}`,
    `WorkingDirectory=${encodeSystemdAbsolutePath(cwd, 'WorkingDirectory')}`,
    `EnvironmentFile=${encodeSystemdAbsolutePath(input.project.environmentFile, 'EnvironmentFile')}`,
    `EnvironmentFile=${encodeSystemdAbsolutePath(environmentFile, 'EnvironmentFile')}`,
    ...environment.map(
      ([name, value]) => `Environment=${encodeEnvironment(name, value)}`,
    ),
    `ExecStart=${renderExecStart(argv, named)}`,
    ...wire.directives,
    ...renderRestartDirectives(policy?.restart ?? UNPOLICED_RESTART),
    ...renderServiceConfinement({
      policy,
      afterKill: [
        `TimeoutStopSec=${stopTimeoutMs}ms`,
        ...renderSuccessExitStatus(boot.successExitCodes),
      ],
      memoryMb: target.resourceBudget.memoryMb,
      cpuPercent: target.resourceBudget.cpuPercent,
      stateRoot: path.join(releaseRuntimeRoot(input.project), 'state'),
      directories: access.directories,
      log: logNamespace ? { namespace: logNamespace } : { file: logFile },
    }),
    '',
    ...(standby ? [] : ['[Install]', 'WantedBy=multi-user.target', '']),
  ].join('\n')}`;
  return {
    processName: input.processName,
    unit: unitName,
    artifactRelativePath: path.join(SYSTEMD_UNIT_ARTIFACT_DIRECTORY, unitName),
    contents,
    sha256: sha256Hex(contents),
    named,
    executable: releaseProcess.executable,
    cwd: releaseProcess.cwd,
    /* What the unit will actually exec, so a reader compares one thing. */
    launcher: argv[0] ?? resolvedLauncher ?? start.executable,
    launcherSha256,
    args: argv.slice(1),
    environmentFile: path.relative(
      path.join(releaseRuntimeRoot(input.project), 'state'),
      environmentFile,
    ),
    projectEnvironmentFile: input.project.environmentFile,
    policy,
    nodeSockets: access.sockets,
    nodeDirectories: access.directories,
    stopTimeoutMs,
    probe: addressBootProbe(boot.probe, {
      process: input.processName,
      variable: releaseProcess.portEnv[0] ?? null,
      port:
        releaseProcess.portEnv[0] === undefined
          ? undefined
          : releaseEnvironment[releaseProcess.portEnv[0]],
    }),
    log,
    logLifecycle,
    logNamespace,
    logPolicyContents: logLifecycle ? managedJournalPolicyContents(logLifecycle) : null,
    logPolicySha256: logLifecycle
      ? sha256Hex(managedJournalPolicyContents(logLifecycle))
      : null,
    logPolicyArtifactRelativePath: logLifecycle
      ? path.join(SYSTEMD_UNIT_ARTIFACT_DIRECTORY, `${unitName}.journal.conf`)
      : null,
  };
}

export function createRevisionBoundSystemdUnits(input: {
  project: ReleaseProject;
  releaseSha: string;
  /** The ports the node issued: every rendering of a unit carries them, or its digest differs. */
  issuedPorts: Readonly<Record<string, string>> | undefined;
}): RevisionBoundSystemdUnit[] {
  const bindings = input.project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd') return [];
  return Object.entries(bindings.processes)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([processName, binding]) => {
      const unit = createRevisionBoundSystemdUnit({ ...input, processName, binding });
      return unit ? [unit] : [];
    });
}
