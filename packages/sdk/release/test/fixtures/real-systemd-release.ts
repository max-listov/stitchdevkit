import { chmod, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcess, runProcessSync } from '../../../../../test/fixtures/run-process.ts';
import { mkdirExactMode, writeFileExactMode } from '../../../src/index.ts';
import { createSystemdSupervisor } from '../../src/adapters/systemd.ts';
import {
  createSystemdHostDriver,
  systemdBindingEnvironmentFile,
} from '../../src/adapters/systemd-host-driver.ts';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
  SystemdManagedBootBinding,
} from '../../src/contract/adapters.ts';
import type { DeploymentReader } from '../../src/contract/deployment-readers.ts';
import type { ReleaseProject } from '../../src/contract/project.ts';
import type {
  SystemdHandshake,
  SystemdManagedPolicy,
} from '../../src/contract/systemd-policy.ts';
import {
  createReleaseLayout,
  ensureReleaseDirectories,
  type ReleaseLayout,
} from '../../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { materializeRuntimeState } from '../../src/engine/runtime-state.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import {
  createRevisionBoundSystemdUnits,
  revisionBoundSystemdUnitArtifactPath,
} from '../../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { portableProject } from './portable-project.ts';
import {
  type DeclaredRuntimeTarget,
  type ProbeSchedule,
  probeScheduleBindings,
  probeScheduleTargets,
  writeProbeSchedules,
} from './real-systemd-schedule.ts';

/**
 * A release of a managed application on the host's real systemd: the units the product renders,
 * installed and started by the product's own host driver, running as an account without root.
 *
 * Every unit and directory it makes carries the `devkit-probe-` prefix, so a leftover is
 * recognisable on a shared host, and `removeProbeUnits` (`test/fixtures/probe-units.ts`) takes
 * them away again.
 */

/**
 * An account that is not the units' and is in none of their groups: the system's `daemon`. A
 * test asks it to cross a directory the units may cross, and expects the refusal.
 */
export const FOREIGN_ACCOUNT: {
  readonly user: string;
  readonly uid: number;
  readonly gid: number;
} = { user: 'daemon', uid: 1, gid: 1 };

/** A second account that is not the units', the web server's: `www-data`. */
export const SECOND_FOREIGN_ACCOUNT: typeof FOREIGN_ACCOUNT = {
  user: 'www-data',
  uid: 33,
  gid: 33,
};

/** What `argv` does when `account` runs it: `ok`, `EACCES`, or what it printed. */
export function asAccount(
  account: { uid: number; gid: number },
  argv: readonly [string, ...string[]],
): string {
  const outcome = runProcessSync(argv, '/', { uid: account.uid, gid: account.gid });
  if (outcome.exitCode === 0) return 'ok';
  return outcome.stderr.includes('Permission denied') ? 'EACCES' : outcome.stderr;
}

/** Whether `FOREIGN_ACCOUNT` may reach `target`: `ok`, or the refusal `stat` printed. */
export function foreignReach(target: string): string {
  return asAccount(FOREIGN_ACCOUNT, ['stat', '-c', '%a', '--', target]);
}

/** The account the units run as: the kernel's overflow user, which owns nothing. */
export const PROBE_ACCOUNT: {
  readonly user: string;
  readonly group: string;
  readonly uid: number;
} = { user: 'nobody', group: 'nogroup', uid: 65534 };

interface ProbeRole {
  name: string;
  dependsOn?: string[];
  /**
   * What the program tells systemd through the package's handshake helper: `READY=1` this long
   * after it started, or nothing at all. Absent, it sends nothing and its unit waits for nothing.
   */
  handshake?: { readyAfterMs: number } | 'never';
  /** The code the program exits with when it is sent `SIGTERM`, as a server that stops by itself. */
  stopExitCode?: number;
  /** What its unit counts as a clean stop beside 0 (`SuccessExitStatus`). */
  successExitCodes?: number[];
}

/**
 * The package's handshake helper and what it imports, copied into the release under their paths in
 * the package: the unit's account reads the release and nothing of the checkout.
 */
const PACKAGE_ROOT = path.join(import.meta.dir, '../../..');
const NOTIFY_HELPER_FILES = [
  'release/src/runtime/systemd-notify.ts',
  'src/load-on-demand.ts',
];
const NOTIFY_HELPER_RELEASE_ROOT = 'dist/sdk';

/**
 * Copies the handshake helper under `root`, readable by every account, and returns the path a
 * program in `root`'s parent imports it by.
 */
export async function copyNotifyHelper(root: string): Promise<string> {
  for (const file of NOTIFY_HELPER_FILES) {
    const destination = path.join(root, file);
    await mkdirExactMode(path.dirname(destination), { mode: 0o755, recursive: true });
    await writeFileExactMode(
      destination,
      await readFile(path.join(PACKAGE_ROOT, file), 'utf8'),
      { mode: 0o644 },
    );
  }
  return `./${path.basename(root)}/${NOTIFY_HELPER_FILES[0]}`;
}

/** The runtime-state path a role declares: nested, so the engine must make directories above it. */
export function probeStatePath(role: string): string {
  return `dist/cache/${role}`;
}

/** What each role's program reports on its first line, once it has tried its state. */
const ProbeReportSchema = z.strictObject({
  role: z.string(),
  release: z.string(),
  uid: z.number(),
  write: z.string(),
  read: z.string(),
  environmentFile: z.string(),
  bindingFile: z.string(),
  listState: z.string(),
  listRuntime: z.string(),
  listBindings: z.string(),
  /** What the handshake helper answered, for a role that sends `READY=1`. */
  notify: z.string().optional(),
});
export type ProbeReport = z.infer<typeof ProbeReportSchema>;

/**
 * The program a role runs. It writes and reads back its own state through the link in the
 * release, tries three things it must not be able to do (read the project environment, read
 * its binding environment, list the state root or the engine's runtime directory), prints the
 * outcome and stays up.
 */
function probeProgram(input: {
  role: string;
  release: string;
  environmentFile: string;
  bindingFile: string;
  stateRoot: string;
  handshake: ProbeRole['handshake'];
  stopExitCode: ProbeRole['stopExitCode'];
}): string {
  const state = probeStatePath(input.role);
  const ready =
    input.handshake === undefined || input.handshake === 'never'
      ? ''
      : `await new Promise((resolve) => setTimeout(resolve, ${input.handshake.readyAfterMs}));
report.notify = (await notifySystemdReady()).status;
`;
  const onStop =
    input.stopExitCode === undefined
      ? ''
      : `process.on('SIGTERM', () => process.exit(${input.stopExitCode}));
`;
  return `import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { notifySystemdReady } from './sdk/release/src/runtime/systemd-notify.ts';
const report = {
  role: ${JSON.stringify(input.role)},
  release: ${JSON.stringify(input.release)},
  uid: process.getuid(),
};
function attempt(label, action) {
  try {
    action();
    report[label] = 'ok';
  } catch (error) {
    report[label] = error && error.code ? error.code : String(error);
  }
}
attempt('write', () => writeFileSync(${JSON.stringify(`${state}/written`)}, 'by ' + report.role));
attempt('read', () => {
  if (readFileSync(${JSON.stringify(`${state}/written`)}, 'utf8') !== 'by ' + report.role)
    throw new Error('read back other bytes');
});
attempt('environmentFile', () => readFileSync(${JSON.stringify(input.environmentFile)}));
attempt('bindingFile', () => readFileSync(${JSON.stringify(input.bindingFile)}));
attempt('listState', () => readdirSync(${JSON.stringify(input.stateRoot)}));
attempt('listRuntime', () => readdirSync(${JSON.stringify(`${input.stateRoot}/runtime`)}));
attempt('listBindings', () => readdirSync(${JSON.stringify(`${input.stateRoot}/runtime/systemd`)}));
${ready}${onStop}console.log(JSON.stringify(report));
setInterval(() => {}, 1 << 30);
`;
}

function probeProcess(role: ProbeRole) {
  return {
    name: role.name,
    cwd: '.',
    executable: `dist/${role.name}.js`,
    outputs: ['dist'],
    runtimeStatePaths: [probeStatePath(role.name)],
    stateRootEnv: [],
    portEnv: [],
    ...(role.dependsOn ? { dependsOn: role.dependsOn } : {}),
    logs: {
      out: `logs/${role.name}.out`,
      error: `logs/${role.name}.err`,
      combined: `logs/${role.name}.log`,
    },
  };
}

export interface ProbeDeployment {
  probe: string;
  runtimeRoot: string;
  project: ReleaseProject;
  roles: readonly ProbeRole[];
  schedules: readonly ProbeSchedule[];
  unitOf(role: string): string;
}

/**
 * The declaration of a deployment whose roles run under systemd as `nobody`.
 *
 * `parent` is a directory the test owns outside every `PrivateTmp`: the unit sees its own `/tmp`
 * and `/var/tmp`, so a runtime root there would not be the one it runs from.
 */
export async function probeDeployment(
  parent: string,
  probe: string,
  roles: readonly ProbeRole[],
  /** The unit's policy and handshake, for a test of what systemd does with them; none without. */
  unit: {
    policy?: SystemdManagedPolicy;
    handshake?: SystemdHandshake;
    /** The accounts besides the units that read the releases (`deploymentReaders`). */
    readers?: DeploymentReader[];
    /** Roles systemd starts on a schedule (`real-systemd-schedule.ts`). */
    schedules?: readonly ProbeSchedule[];
  } = {},
): Promise<ProbeDeployment> {
  /* The host's directory above the runtime root, as `/srv` is: searchable by every account. */
  await chmod(parent, 0o755);
  const runtimeRoot = path.join(parent, 'app');
  const unitOf = (role: string) => `${probe}-${role}.service`;
  /* An absolute launcher every account may run; the test's own may sit behind a home. */
  const launcher = await realpath(process.execPath);
  const boot: SystemdManagedBootBinding = {
    launcher,
    args: [],
    user: PROBE_ACCOUNT.user,
    group: PROBE_ACCOUNT.group,
    probe: { kind: 'application-state', timeoutMs: 10_000 },
    ...(unit.policy ? { policy: unit.policy } : {}),
    ...(unit.handshake ? { handshake: unit.handshake } : {}),
  };
  const bound = boundReleaseProject({
    ...portableProject,
    id: probe,
    runtimeRoot,
    environmentFile: path.join(runtimeRoot, 'state/app.env'),
    runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    processSupervisor: createSystemdSupervisor({
      driver: createSystemdHostDriver(),
      processes: Object.fromEntries(
        roles.map((role) => [
          role.name,
          {
            unit: unitOf(role.name),
            boot: role.successExitCodes
              ? { ...boot, successExitCodes: role.successExitCodes }
              : boot,
          },
        ]),
      ),
      schedules: probeScheduleBindings(unit.schedules ?? [], unitOf, launcher),
    }),
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        ...roles.map(
          (role): DeclaredRuntimeTarget => ({
            id: role.name,
            kind: 'systemd',
            unit: unitOf(role.name),
            lifecycle: 'continuous',
            criticality: 'critical',
            resourceBudget: { memoryMb: 256, cpuPercent: 100 },
            operator: { app: probe, process: role.name },
          }),
        ),
        ...probeScheduleTargets(unit.schedules ?? [], unitOf, probe),
      ],
    },
    processes: roles.map(probeProcess),
    probes: [],
  });
  /*
   * The roles here are processes; a web server reading their releases is stated on the bound
   * project, because what these tests ask is what systemd and the ACL do with a reader.
   */
  const project = { ...bound, deploymentReaders: unit.readers ?? [] };
  return { probe, runtimeRoot, project, roles, schedules: unit.schedules ?? [], unitOf };
}

/** The engine's layout of one release; it reads the project and the SHA, never the command. */
function layoutOf(deployment: ProbeDeployment, sha: string): ReleaseLayout {
  return createReleaseLayout(
    ReleaseOptionsSchema.parse({ command: 'verify', sha, project: deployment.project }),
  );
}

/**
 * Prepares one release the way `prepare` leaves it: the runtime directories, a release tree with
 * the roles' programs and generations, the revision-bound unit artifacts, and the runtime state
 * materialised by the engine for the declared account.
 *
 * The project environment holds a secret and lives in the state root with the mode an operator
 * gives it, so the units' own attempt to read it says whether the state root exposed it.
 */
export async function prepareProbeRelease(
  deployment: ProbeDeployment,
  sha: string,
): Promise<ReleaseProcessContext> {
  const layout = layoutOf(deployment, sha);
  /* The operator's part, before the first release: the runtime root and the environment. */
  await mkdirExactMode(layout.runtimeRoot, { mode: 0o755, recursive: true });
  await mkdirExactMode(layout.stateRoot, { mode: 0o750, recursive: true });
  try {
    await writeFileExactMode(layout.environmentFile, 'PROBE_SECRET=not-for-the-unit\n', {
      mode: 0o600,
    });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST'))
      throw error;
  }
  await ensureReleaseDirectories(layout);
  /* A release tree every account may read, whatever the umask of the run that prepares it. */
  await mkdirExactMode(path.join(layout.releaseRoot, 'dist'), {
    mode: 0o755,
    recursive: true,
  });
  for (const role of deployment.roles) {
    await writeFileExactMode(
      path.join(layout.releaseRoot, `dist/${role.name}.js`),
      probeProgram({
        role: role.name,
        release: sha,
        environmentFile: layout.environmentFile,
        bindingFile: systemdBindingEnvironmentFile(layout.stateRoot, role.name),
        stateRoot: layout.stateRoot,
        handshake: role.handshake,
        stopExitCode: role.stopExitCode,
      }),
      { mode: 0o644 },
    );
  }
  await copyNotifyHelper(path.join(layout.releaseRoot, NOTIFY_HELPER_RELEASE_ROOT));
  const context: ReleaseProcessContext = {
    project: deployment.project,
    sha,
    releaseRoot: layout.releaseRoot,
    currentLink: layout.currentLink,
    stateRoot: layout.stateRoot,
  };
  await writeFile(
    layout.metadataPath,
    JSON.stringify({
      sha,
      runtimeGenerations: Object.fromEntries(
        deployment.roles.map((role) => [
          role.name,
          createRuntimeGeneration(context, role.name),
        ]),
      ),
    }),
  );
  for (const unit of createRevisionBoundSystemdUnits({
    project: deployment.project,
    releaseSha: sha,
    issuedPorts: undefined,
  })) {
    const artifact = revisionBoundSystemdUnitArtifactPath(layout.releaseRoot, unit.unit);
    await mkdirExactMode(path.dirname(artifact), { mode: 0o755, recursive: true });
    await writeFileExactMode(artifact, unit.contents, { mode: 0o644 });
  }
  await writeProbeSchedules(deployment, layout, sha);
  await materializeRuntimeState({
    project: deployment.project,
    releaseRoot: layout.releaseRoot,
    runtimeStateRoot: layout.runtimeStateRoot,
  });
  return context;
}

/**
 * Activates a prepared release through the product's systemd supervisor: every role, or only the
 * `selected` ones, the rest staying bound to the release `retained` from before, as a per-role
 * release leaves them.
 */
export async function activateProbeRelease(
  deployment: ProbeDeployment,
  context: ReleaseProcessContext,
  selection?: { selected: readonly string[]; retained: ReleaseProcessContext },
): Promise<void> {
  const names = deployment.roles.map((role) => role.name);
  const selected = new Set(selection?.selected ?? names);
  const supervisor = deployment.project.processSupervisor;
  const before = await supervisor.inspect(context);
  const actions: ReleaseProcessActivationInput['actions'] = {};
  for (const name of names) actions[name] = selected.has(name) ? 'reconcile' : 'skip';
  const bound = (name: string) =>
    selected.has(name) || selection === undefined ? context : selection.retained;
  await supervisor.activate(context, {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    targetBindingStrategy: 'disruptive',
    selectedProcesses: [...selected],
    bindings: Object.fromEntries(
      names.map((name) => [
        name,
        { sha: bound(name).sha, releaseRoot: bound(name).releaseRoot, outputs: {} },
      ]),
    ),
    before,
    actions,
    async switchCurrent() {},
  });
}

/** The line a role's program of release `sha` printed into the log its unit appends to, or `null`. */
export async function probeReport(
  deployment: ProbeDeployment,
  role: string,
  sha: string,
): Promise<ProbeReport | null> {
  const log = path.join(deployment.runtimeRoot, 'state', `logs/${role}.log`);
  let text: string;
  try {
    text = await readFile(log, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    const report = ProbeReportSchema.parse(JSON.parse(line));
    if (report.release === sha) return report;
  }
  return null;
}

/** One systemd property of a unit, as `systemctl show` reports it. */
export async function unitProperty(unit: string, property: string): Promise<string> {
  const shown = await runProcess(
    ['systemctl', 'show', `--property=${property}`, '--value', '--', unit],
    '/',
  );
  if (shown.exitCode !== 0)
    throw new Error(`systemctl show ${unit} failed: ${shown.stderr || shown.stdout}`);
  return shown.stdout;
}

/** A monotonic timestamp property as a number, refused when systemd never recorded it. */
export async function monotonicOf(unit: string, property: string): Promise<number> {
  const raw = await unitProperty(unit, property);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${unit} has no ${property}: ${JSON.stringify(raw)}`);
  return value;
}
