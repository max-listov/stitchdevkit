import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import type { DeclaredBootProbe } from '../contract/boot-probe.ts';
import {
  getReleaseProcessBindingEnvironment,
  RELEASE_IDENTITY_FILE_ENV,
} from '../contract/environment.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { readObservedReleaseBinding } from '../contract/release-environment-prefix.ts';
import { assertPreManagedSystemdRelease } from '../managed-application/historical-release-identity.ts';
import {
  type ReleaseProcessBinding,
  type ReleaseProcessSnapshot,
  ReleaseProcessSnapshotSchema,
} from '../process/process-binding.ts';
import {
  captureGenerationEnvironment,
  generationEnvironment,
} from '../runtime/generation.ts';
import { readRuntimeGeneration } from '../runtime/generation-read.ts';
import {
  assertBindingPaths,
  assertSnapshotBinding,
} from './process-binding-assertions.ts';
import type {
  SystemdProcessBinding,
  SystemdSupervisorDriver,
  SystemdUnitObservation,
  SystemdUnitState,
} from './systemd-host-driver.ts';

export function expectedEnvironment(
  context: ReleaseProcessContext,
  processName: string,
  binding: Pick<ReleaseProcessBinding, 'sha' | 'releaseRoot'>,
): Record<string, string> {
  return getReleaseProcessBindingEnvironment(context.project, processName, {
    sha: binding.sha,
    releaseRoot: binding.releaseRoot,
    stateRoot: context.stateRoot,
    ...(context.issuedPorts ? { issuedPorts: context.issuedPorts } : {}),
    ...(context.issuedDatabase ? { issuedDatabase: context.issuedDatabase } : {}),
  });
}

/**
 * Whether the kernel's executable of a process is the interpreter its generation declared. The kernel
 * names the file it ran, with every link resolved, while a declaration may name a link to it (a
 * `~/.bun/bin/bun` that points into the installed runtime): read literally, the unit this release wrote
 * looked foreign, and its process was refused as running outside its release.
 */
async function isTheInterpreter(
  executable: string,
  interpreter: string,
): Promise<boolean> {
  if (executable === interpreter) return true;
  // tolerates: an interpreter path that no longer resolves names no file the process could be running.
  return executable === (await realpath(interpreter).catch(() => null));
}

/**
 * The arguments the process was started with. A program may write its title over them (`next start`
 * under node reads `next-server (v16.5.1)` in `/proc/<pid>/cmdline`), and then only the kernel's
 * executable is left of the launch: the arguments are read from the `ExecStart` of the installed
 * unit, which systemd executed and whose digest the binding holds, and only while the kernel's
 * executable is that line's program and the declared interpreter.
 */
async function launchedArgv(
  runtime: NonNullable<SystemdUnitObservation['runtime']>,
  definitionArgv: readonly string[] | undefined,
  boot: { interpreter?: string; executable: string },
): Promise<readonly string[]> {
  const program = definitionArgv?.[0];
  if (
    !boot.interpreter ||
    !definitionArgv ||
    program === undefined ||
    runtime.argv.includes(boot.executable)
  )
    return runtime.argv;
  const launched =
    (await isTheInterpreter(runtime.executable, boot.interpreter)) &&
    (await isTheInterpreter(runtime.executable, program));
  return launched ? definitionArgv : runtime.argv;
}

async function snapshot(
  context: ReleaseProcessContext,
  processName: string,
  observation: SystemdUnitObservation,
): Promise<{ value: ReleaseProcessSnapshot; mismatches: string[] } | null> {
  const releaseProcess = getReleaseProcesses(context.project).find(
    (candidate) => candidate.name === processName,
  );
  const runtime = observation.runtime;
  const observedBinding = runtime
    ? readObservedReleaseBinding(runtime.environment)
    : null;
  if (!releaseProcess || !runtime || !observedBinding) {
    return null;
  }
  const { sha: releaseSha, releaseRoot } = observedBinding;
  if (
    context.project.managedApplicationRuntime &&
    !runtime.environment[RELEASE_IDENTITY_FILE_ENV]
  ) {
    await assertPreManagedSystemdRelease({
      project: context.project,
      releaseSha,
      releaseRoot,
      releasesRoot: path.dirname(context.releaseRoot),
      unit: observation.unit,
    });
  }
  const generation = await readRuntimeGeneration(context, processName, {
    sha: releaseSha,
    releaseRoot,
  });
  const expected = generationEnvironment(context, processName, {
    sha: releaseSha,
    releaseRoot,
    runtimeGeneration: generation,
  });
  const canonicalEnvironment = Object.entries(expected).every(
    ([name, value]) => runtime.environment[name] === value,
  );
  const expectedExecutable = generation.boot.executable;
  const argv = await launchedArgv(runtime, observation.definitionArgv, generation.boot);
  const preArgs = generation.boot.interpreterArgs ?? [];
  const executableIndex = 1 + preArgs.length;
  const executableCanonical = generation.boot.interpreter
    ? (await isTheInterpreter(runtime.executable, generation.boot.interpreter)) &&
      argv[executableIndex] === expectedExecutable
    : runtime.executable === expectedExecutable ||
      argv[executableIndex] === expectedExecutable;
  const expectedArgv =
    !generation.boot.interpreter && runtime.executable === expectedExecutable
      ? [argv[0], ...generation.boot.args]
      : [argv[0], ...preArgs, expectedExecutable, ...generation.boot.args];
  const argsCanonical = JSON.stringify(argv) === JSON.stringify(expectedArgv);
  const mismatches = [
    ...(canonicalEnvironment ? [] : ['environment']),
    ...(runtime.cwd === generation.boot.cwd ? [] : ['working directory']),
    ...(executableCanonical ? [] : ['executable']),
    ...(argsCanonical ? [] : ['arguments']),
  ];
  const value = ReleaseProcessSnapshotSchema.parse({
    pid: observation.pid,
    restartCount: observation.restartCount,
    startedAt: observation.startedAt,
    startTime:
      observation.startTime ??
      (observation.startedAt === 0
        ? { status: 'unknown', reason: 'not-reported' }
        : {
            status: 'unknown',
            reason: 'undeclared-clock-domain',
            rawValue: observation.startedAt,
          }),
    ...(observation.epochStart ? { epochStart: observation.epochStart } : {}),
    status: observation.state === 'active' ? 'online' : observation.state,
    cwd: runtime.cwd,
    executable: executableCanonical ? expectedExecutable : runtime.executable,
    releaseSha,
    releaseRoot,
    runtimeGeneration: generation,
    releaseEnvironment: captureGenerationEnvironment(
      context,
      generation,
      runtime.environment,
    ),
    ...(observation.definitionSha256
      ? { supervisorDefinitionSha256: observation.definitionSha256 }
      : {}),
    definitionCanonical:
      canonicalEnvironment &&
      runtime.cwd === generation.boot.cwd &&
      executableCanonical &&
      argsCanonical,
  });
  return { value, mismatches };
}

function assertUnitBindings(
  context: ReleaseProcessContext,
  bindings: Readonly<Record<string, SystemdProcessBinding>>,
): void {
  const processNames = getReleaseProcesses(context.project)
    .map((process) => process.name)
    .sort();
  const bindingNames = Object.keys(bindings).sort();
  if (
    processNames.length !== bindingNames.length ||
    processNames.some((name, index) => name !== bindingNames[index])
  ) {
    throw new Error(
      'systemd bindings must name every declared release process exactly once',
    );
  }
}

export async function observeAll(
  context: ReleaseProcessContext,
  bindings: Readonly<Record<string, SystemdProcessBinding>>,
  driver: SystemdSupervisorDriver,
): Promise<{
  observations: Record<string, SystemdUnitObservation>;
  snapshots: Record<string, ReleaseProcessSnapshot>;
  /** What of each observed boot definition differs from its generation; empty when canonical. */
  definitionMismatches: Record<string, string[]>;
}> {
  assertUnitBindings(context, bindings);
  const entries = await Promise.all(
    Object.entries(bindings).map(
      async ([name, binding]): Promise<[string, SystemdUnitObservation]> => [
        name,
        await driver.observe(binding.unit),
      ],
    ),
  );
  const observations = Object.fromEntries(entries);
  const snapshotEntries = await Promise.all(
    entries.map(
      async ([name, observation]): Promise<
        [string, Awaited<ReturnType<typeof snapshot>>]
      > => [name, await snapshot(context, name, observation)],
    ),
  );
  const snapshots = Object.fromEntries(
    snapshotEntries.flatMap(([name, observed]) =>
      observed ? [[name, observed.value]] : [],
    ),
  );
  const definitionMismatches = Object.fromEntries(
    snapshotEntries.flatMap(([name, observed]) =>
      observed ? [[name, observed.mismatches]] : [],
    ),
  );
  return { observations, snapshots, definitionMismatches };
}

/**
 * How long a restarted managed process is given to become observable.
 *
 * The declared boot probe timeout, and nothing invented: the project already
 * states how long this process may take to prove it came up, so the readback
 * has no business choosing a second number. A process with no declared probe
 * gets no budget, because there is nothing to read one from — inventing one
 * there would be a guess about somebody else's application.
 */
export function readbackBudgetMs(
  /* Narrowed to what it reads: the declared probe, and nothing else about a binding. */
  processes: Readonly<
    Record<
      string,
      { boot?: { probe?: DeclaredBootProbe | { url: string; timeoutMs: number } } }
    >
  >,
  mutated: readonly string[],
): number {
  let budget = 0;
  for (const name of mutated) {
    const probe = processes[name]?.boot?.probe;
    if (!probe) continue;
    budget = Math.max(budget, probe.timeoutMs);
  }
  return budget;
}

/**
 * A process that has not answered yet has not failed.
 *
 * `systemctl restart` returns as soon as the unit is `active`, and `Type=simple`
 * makes that the moment the fork succeeds — not the moment the process is
 * readable. The snapshot is built from the process's own environment, so in that
 * window there is no environment to read, `snapshot()` returns null, and the
 * binding check saw an absent snapshot as `status !== 'online'`. Measured on a
 * live node: the rollback began 15ms after `systemctl` returned, the application
 * logged its first line 85ms later and was serving 250ms after that, and the
 * release was rolled back twice in a row for a build that was healthy both
 * times. What decided green from red was how fast the *previous* instance had
 * stopped — the same code, the same build, a different race.
 *
 * So absence is retried and observation is not: a snapshot that exists and
 * disagrees fails immediately, because that is a fact, while a snapshot that is
 * not there yet is only ignorance and ignorance is not evidence of ill health.
 * Bounded by what the project declared, so a process that never comes up still
 * fails — one probe timeout later instead of instantly, which is the difference
 * between a verdict and a coin toss.
 */
const READBACK_POLL_INTERVAL_MS = 50;

export async function observeUntilReadable(
  context: ReleaseProcessContext,
  processes: Readonly<Record<string, SystemdProcessBinding>>,
  driver: SystemdSupervisorDriver,
  awaited: readonly string[],
): Promise<Awaited<ReturnType<typeof observeAll>>> {
  const budgetMs = readbackBudgetMs(processes, awaited);
  let result = await observeAll(context, processes, driver);
  if (budgetMs === 0) return result;
  const deadline = Date.now() + budgetMs;
  while (
    awaited.some((name) => result.snapshots[name] === undefined) &&
    Date.now() < deadline
  ) {
    await Bun.sleep(Math.min(READBACK_POLL_INTERVAL_MS, deadline - Date.now()));
    result = await observeAll(context, processes, driver);
  }
  /*
   * Once the declared budget is spent, silence stops being ignorance and
   * becomes the answer — and the refusal says which budget it waited out, so a
   * reader can tell "this process never came up" from "we looked too early",
   * which is precisely the pair that was indistinguishable before.
   */
  const unobservable = awaited.filter((name) => result.snapshots[name] === undefined);
  if (unobservable.length > 0) {
    throw new Error(
      `process-not-observable-within-boot-probe: ${unobservable.join(', ')} did not expose a readable runtime within the declared ${budgetMs}ms boot probe budget (${unobservable.map((name) => describeUnread(result.observations[name])).join('; ')})`,
    );
  }
  return result;
}

/** What systemd says of a unit whose process was never read, and whether waiting could have helped. */
function describeUnread(observation: SystemdUnitObservation | undefined): string {
  if (!observation) return 'its unit was not observed';
  const { unit, activeState, subState, pid, result, runtimeDenied } = observation;
  const state = `${unit} is ${activeState}/${subState}${pid > 0 ? ` with PID ${pid}` : ' with no process'}${result && result !== 'success' ? `, result ${result}` : ''}`;
  return runtimeDenied
    ? `${state}, and this release may not read /proc/${pid}: it needs root with CAP_SYS_PTRACE, which a container has only when it is given`
    : state;
}

export function assertCanonicalSnapshot(
  name: string,
  value: ReleaseProcessSnapshot | undefined,
  binding: ReleaseProcessBinding,
): void {
  assertSnapshotBinding(name, value, binding);
  if (!value?.definitionCanonical) {
    throw new Error(
      `Process has non-canonical systemd runtime binding: ${name} was observed without a canonical unit definition, so the unit systemd is running is not the one this release wrote`,
    );
  }
  assertBindingPaths({
    name,
    cwd: value.cwd,
    executable: value.executable,
    releaseRoot: binding.releaseRoot,
  });
}

/**
 * Which environment keys differ, never what they hold.
 *
 * The comparison that refuses is over values, and the message that reports it
 * must not be: a release environment carries credentials, and this sentence is
 * written into an attempt record that outlives the run.
 */
export function describeEnvironmentDifference(
  observed: readonly (readonly [string, string])[],
  intended: readonly (readonly [string, string])[],
): string {
  const observedByKey = new Map(observed);
  const intendedByKey = new Map(intended);
  const keys = [...new Set([...observedByKey.keys(), ...intendedByKey.keys()])].sort();
  const differing = keys.filter(
    (key) => observedByKey.get(key) !== intendedByKey.get(key),
  );
  const missing = differing.filter((key) => !observedByKey.has(key));
  const unexpected = differing.filter((key) => !intendedByKey.has(key));
  const changed = differing.filter(
    (key) => observedByKey.has(key) && intendedByKey.has(key),
  );
  const parts = [
    missing.length > 0 ? `missing ${missing.join(', ')}` : null,
    unexpected.length > 0 ? `unexpected ${unexpected.join(', ')}` : null,
    changed.length > 0 ? `changed ${changed.join(', ')}` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join('; ') : 'no key, only ordering';
}

export function assertExactBindingSnapshot(
  name: string,
  value: ReleaseProcessSnapshot | undefined,
  binding: ReleaseProcessBinding,
): ReleaseProcessSnapshot {
  assertSnapshotBinding(name, value, binding);
  if (!value) throw new Error(`Process snapshot is missing: ${name}`);
  assertBindingPaths({
    name,
    cwd: value.cwd,
    executable: value.executable,
    releaseRoot: binding.releaseRoot,
  });
  const observedEnvironment = Object.entries(value.releaseEnvironment ?? {}).sort(
    ([left], [right]) => left.localeCompare(right),
  );
  const intendedEnvironment = Object.entries(binding.releaseEnvironment ?? {}).sort(
    ([left], [right]) => left.localeCompare(right),
  );
  if (
    binding.releaseEnvironment &&
    JSON.stringify(observedEnvironment) !== JSON.stringify(intendedEnvironment)
  ) {
    /*
     * The keys and not the values: an environment carries secrets, and a
     * refusal is written into durable evidence. Which key differs is what the
     * reader needs, and it is the half that is safe to say.
     */
    throw new Error(
      `Process has non-canonical release environment: ${name} differs at ${describeEnvironmentDifference(observedEnvironment, intendedEnvironment)}`,
    );
  }
  if (
    binding.supervisorDefinitionSha256 &&
    value.supervisorDefinitionSha256 !== binding.supervisorDefinitionSha256
  ) {
    throw new Error(
      `Process has non-canonical supervisor definition: ${name} observed ${value.supervisorDefinitionSha256 ?? 'none'}, expected ${binding.supervisorDefinitionSha256}`,
    );
  }
  if (binding.runtimeGeneration && !value.definitionCanonical)
    throw new Error(
      `Process boot definition differs from its proven generation: ${name}`,
    );
  return binding.releaseEnvironment || binding.supervisorDefinitionSha256
    ? { ...value, definitionCanonical: true }
    : value;
}

export function observedStates(
  observations: Readonly<Record<string, SystemdUnitObservation>>,
): Record<string, SystemdUnitState> {
  return Object.fromEntries(
    Object.entries(observations).map(([name, observation]) => [name, observation.state]),
  );
}
