import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { roleAddressEnvironment } from '../app/role-addresses.ts';
import { getReleaseProcessEnvironment } from '../contract/environment.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import type { RuntimeOperatorLog } from '../contract/runtime-manifest.ts';
import {
  type SystemdScheduleBinding,
  systemdTimerOf,
} from '../contract/systemd-schedule.ts';
import { TRAFFIC_SWITCH_ADDRESS_ENV } from '../traffic-switch/node-layout.ts';
import { type NamedLauncher, namedLauncher, renderExecStart } from './named-launcher.ts';
import { SYSTEMD_UNIT_ARTIFACT_DIRECTORY } from './systemd-boot-binding.ts';
import { systemdNodeAccess } from './systemd-node-access.ts';
import { renderScheduleDirectives } from './systemd-schedule-directives.ts';
import { renderServiceConfinement } from './systemd-service-confinement.ts';
import {
  encodeArgv,
  encodeEnvironment,
  encodeScalar,
  encodeSystemdAbsolutePath,
} from './systemd-unit-values.ts';

/**
 * The two units of a scheduled role, as a release carries them in `.release/systemd/`: a
 * `oneshot` service that runs the role's command and ends, and the timer that starts it.
 *
 * The service records each run where the engine reads it (`scheduledRunRecords`): as it starts,
 * the invocation and the moment; as it ends, the invocation, systemd's verdict (`$SERVICE_RESULT`,
 * `$EXIT_CODE`, `$EXIT_STATUS`) and the moment. Both are written by systemd's own `ExecStartPre=`
 * and `ExecStopPost=`, as root (`+`), into the deployment's engine directory, by a shell the node
 * has: no process stays up between runs and the application writes nothing. Chosen over the
 * journal by `INVOCATION_ID` because a file on the state disk survives a reboot and outlives the
 * journal's rotation and vacuum, which the journal does not promise; and over reading `Result=`
 * and `ExecMainStatus=` when asked, because systemd resets both when the next run starts
 * (measured on systemd 259: read during a run after a failed one, `Result=success`).
 */

interface ScheduledSystemdUnit {
  unit: string;
  artifactRelativePath: string;
  contents: string;
  sha256: string;
  /** The link that names the process of the service; a timer starts none. */
  named: NamedLauncher | null;
}

export interface ScheduledSystemdUnits {
  name: string;
  run: SystemdScheduleBinding['run'];
  /** Node-installed launcher path when this scheduled role omits an explicit launcher. */
  launcher?: string;
  /** SHA-256 of the node-installed launcher when node-managed. */
  launcherSha256?: string;
  /**
   * Where a run's output goes, in the words a reader is given: the journal namespace the service
   * writes into (`LogNamespace=`), so `apps logs` asks that journal and not the host's, where only
   * systemd's own lines about the start and the stop are.
   */
  log: RuntimeOperatorLog;
  service: ScheduledSystemdUnit;
  timer: ScheduledSystemdUnit;
}

/** Where a scheduled role's runs are recorded: the start of the latest, the end of the last. */
function scheduledRunRecords(
  stateRoot: string,
  unit: string,
): { started: string; finished: string } {
  const directory = path.join(stateRoot, 'runtime', 'systemd');
  return {
    started: path.join(directory, `${unit}.run-started.json`),
    finished: path.join(directory, `${unit}.run-finished.json`),
  };
}

/**
 * A shell line systemd runs as root that writes `json` (printf format and its arguments) to
 * `target` through a temporary file and a rename, so a reader never sees half a record. The
 * script is one word of the command line: systemd expands `%` and `$` in it, so `encodeArgv` doubles
 * both and every `$NAME` reaches the shell, which reads it from the run's environment.
 */
function recordLine(
  prefix: '+' | '-+',
  target: string,
  format: string,
  values: readonly string[],
  read?: string,
): string {
  for (const file of [target, read])
    if (file !== undefined && !/^\/[A-Za-z0-9_./@+,:-]+$/.test(file))
      throw new Error(
        `scheduled-run-record-path-unsupported: ${file} holds a character the record's shell line does not quote`,
      );
  const temporary = `${target}.tmp`;
  /*
   * `$s`: the start this run's `ExecStartPre=` recorded, when the start record still names this
   * invocation, else `null`. Read with `cut` and `tr`, not `${…}`, which systemd would expand.
   */
  const start =
    read === undefined
      ? ''
      : `s=; grep -q "$INVOCATION_ID" '${read}' 2>/dev/null && s=$(cut -d: -f3 '${read}' | tr -dc 0-9); [ -n "$s" ] || s=null; `;
  const script = `umask 022; ${start}printf '${format}\\n' ${values.join(' ')} > '${temporary}' && mv -f '${temporary}' '${target}'`;
  return `${prefix}/bin/sh -c ${encodeArgv(script)}`;
}

/**
 * Epoch milliseconds derived from full 9-digit `%N` instead of `%3N`: uutils coreutils `date`
 * (0.10.0, shipped on modern Ubuntu hosts) drops leading zeros before truncating `%3N`, turning
 * `.008794034` s into `879` ms (+871 ms) and inverting `finishedAtMs - startedAtMs`.
 */
const NOW_EPOCH_MS_ARG = '"$(($(date +%s%N)/1000000))"';

function startRecord(target: string): string {
  /* A run whose start cannot be recorded does not run: the record would name the run before. */
  return recordLine('+', target, '{"invocationId":"%s","startedAtMs":%s}', [
    '"$INVOCATION_ID"',
    NOW_EPOCH_MS_ARG,
  ]);
}

function finishRecord(records: ReturnType<typeof scheduledRunRecords>): string {
  /* `-`: what the run ended with is systemd's verdict, not the record's. */
  return recordLine(
    '-+',
    records.finished,
    '{"invocationId":"%s","result":"%s","exitCode":"%s","exitStatus":"%s","startedAtMs":%s,"finishedAtMs":%s}',
    [
      '"$INVOCATION_ID"',
      '"$SERVICE_RESULT"',
      '"$EXIT_CODE"',
      '"$EXIT_STATUS"',
      '"$s"',
      NOW_EPOCH_MS_ARG,
    ],
    /* The end carries its own start: the next run's start record replaces the one it read. */
    records.started,
  );
}

export function createScheduledSystemdUnits(input: {
  project: ReleaseProject;
  releaseSha: string;
  name: string;
  binding: SystemdScheduleBinding;
}): ScheduledSystemdUnits {
  const { binding } = input;
  const runtimeRoot = releaseRuntimeRoot(input.project);
  const stateRoot = path.join(runtimeRoot, 'state');
  const releaseRoot = path.join(runtimeRoot, 'releases', input.releaseSha);
  const records = scheduledRunRecords(stateRoot, binding.unit);
  const resolvedLauncher =
    binding.launcher ?? input.project.nodeRuntimeLauncher?.executable;
  if (!resolvedLauncher) {
    throw new Error(
      `node-runtime-launcher-unresolved: scheduled systemd unit ${binding.unit} omits launcher and project has no resolved nodeRuntimeLauncher`,
    );
  }
  const nodeManagedLauncher = binding.launcher === undefined;
  const launcherSha256 =
    nodeManagedLauncher && input.project.nodeRuntimeLauncher?.sha256
      ? input.project.nodeRuntimeLauncher.sha256
      : undefined;
  const argv = [
    resolvedLauncher,
    ...binding.launcherArgs,
    path.join(releaseRoot, binding.entrypoint),
    ...binding.args,
  ];
  const named = namedLauncher(
    path.join(releaseRoot, SYSTEMD_UNIT_ARTIFACT_DIRECTORY),
    binding.unit,
    resolvedLauncher,
  );
  const identity = Object.entries(
    getReleaseProcessEnvironment(input.project, {
      sha: input.releaseSha,
      releaseRoot,
      stateRoot,
    }),
  )
    .filter(([name]) => name.startsWith('DEVKIT_RELEASE_'))
    .sort(([left], [right]) => left.localeCompare(right));
  const timerUnit = systemdTimerOf(binding.unit);
  const service = `${[
    '[Unit]',
    `Description=${encodeScalar(`${input.project.id} ${input.name} (${input.releaseSha})`, 'Description')}`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    /* A run is a process that ends: systemd counts the start done when it exits 0. */
    'Type=oneshot',
    `User=${binding.user}`,
    `Group=${binding.group}`,
    `WorkingDirectory=${encodeSystemdAbsolutePath(path.join(releaseRoot, binding.cwd), 'WorkingDirectory')}`,
    `EnvironmentFile=${encodeSystemdAbsolutePath(input.project.environmentFile, 'EnvironmentFile')}`,
    ...identity.map(([name, value]) => `Environment=${encodeEnvironment(name, value)}`),
    ...Object.entries(
      roleAddressEnvironment(input.name, input.project.nodeRoleAddresses ?? {}),
    ).map(([name, value]) => `Environment=${encodeEnvironment(name, value)}`),
    ...(input.project.nodeTrafficSwitchAddress !== undefined
      ? [
          `Environment=${encodeEnvironment(TRAFFIC_SWITCH_ADDRESS_ENV, input.project.nodeTrafficSwitchAddress)}`,
        ]
      : []),
    `ExecStartPre=${startRecord(records.started)}`,
    `ExecStart=${renderExecStart(argv, named)}`,
    `ExecStopPost=${finishRecord(records)}`,
    /* The budget of one run: a run still going when it is spent is killed and recorded `timeout`. */
    `TimeoutStartSec=${binding.run.timeoutMs}ms`,
    ...renderServiceConfinement({
      policy: binding.policy,
      afterKill: [],
      memoryMb: binding.memoryMb,
      cpuPercent: binding.cpuPercent,
      stateRoot,
      directories: systemdNodeAccess(input.project, {
        nodeSockets: binding.nodeSockets,
        nodeDirectories: binding.nodeDirectories,
      }).directories,
      log: binding.logNamespace ? { namespace: binding.logNamespace } : 'journal',
    }),
    '',
  ].join('\n')}`;
  const timer = `${[
    '[Unit]',
    `Description=${encodeScalar(`${input.project.id} ${input.name} schedule (${input.releaseSha})`, 'Description')}`,
    '',
    '[Timer]',
    ...renderScheduleDirectives(binding.run.schedule),
    `Unit=${binding.unit}`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n')}`;
  const unitOf = (
    unit: string,
    contents: string,
    named: NamedLauncher | null,
  ): ScheduledSystemdUnit => ({
    unit,
    artifactRelativePath: path.join(SYSTEMD_UNIT_ARTIFACT_DIRECTORY, unit),
    contents,
    sha256: sha256Hex(contents),
    named,
  });
  return {
    name: input.name,
    run: binding.run,
    ...(nodeManagedLauncher ? { launcher: resolvedLauncher } : {}),
    ...(launcherSha256 ? { launcherSha256 } : {}),
    log: binding.logNamespace
      ? { kind: 'journal', namespace: binding.logNamespace }
      : { kind: 'journal' },
    service: unitOf(binding.unit, service, named),
    timer: unitOf(timerUnit, timer, null),
  };
}

/** Every scheduled role of the project's systemd supervisor, by name. */
export function createScheduledSystemdUnitsOf(input: {
  project: ReleaseProject;
  releaseSha: string;
}): ScheduledSystemdUnits[] {
  const bindings = input.project.processSupervisor.runtimeBindings;
  if (bindings?.kind !== 'systemd' || !bindings.schedules) return [];
  return Object.entries(bindings.schedules)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, binding]) => createScheduledSystemdUnits({ ...input, name, binding }));
}

const ScheduledRunStartedSchema = z.strictObject({
  invocationId: z.string().regex(/^[0-9a-f]{32}$/),
  startedAtMs: z.number().int().nonnegative(),
});

/** systemd's verdict on a run as `ExecStopPost=` saw it (`$SERVICE_RESULT`, `$EXIT_CODE`, `$EXIT_STATUS`). */
const ScheduledRunFinishedSchema = z.strictObject({
  invocationId: z.string().regex(/^[0-9a-f]{32}$/),
  result: z.string().min(1),
  exitCode: z.string(),
  exitStatus: z.string(),
  /** Null when the run's start was not recorded (its `ExecStartPre=` did not run). */
  startedAtMs: z.number().int().nonnegative().nullable(),
  finishedAtMs: z.number().int().nonnegative(),
});

async function readRecord<T>(file: string, schema: z.ZodType<T>): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  return schema.parse(JSON.parse(text));
}

/**
 * The latest run of a scheduled role as its records hold it: when it started, and how the last
 * one that ended did. A start newer than the end is a run in progress.
 */
export async function readScheduledRuns(stateRoot: string, unit: string) {
  const records = scheduledRunRecords(stateRoot, unit);
  return {
    started: await readRecord(records.started, ScheduledRunStartedSchema),
    finished: await readRecord(records.finished, ScheduledRunFinishedSchema),
  };
}
