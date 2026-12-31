import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
  RUN_REST_ENVIRONMENT,
} from '../../../src/node-run-environment.ts';
import { isStrictlyInside } from '../artifact/project-containment.ts';

const DEVKIT_HOST_DELEGATED_ENVIRONMENT = 'DEVKIT_HOST_DELEGATED';
const DEVKIT_MACHINE_DELEGATED_ENVIRONMENT = 'DEVKIT_MACHINE_DELEGATED';

/**
 * Node-level controller commands that must reach the machine's independently installed `devkit`
 * program even when `bun run` places `node_modules/.bin` ahead of the machine binary on `PATH`.
 */
const MachineControllerCommands: ReadonlySet<string> = new Set([
  'consumer-update',
  'consumer-issuer-configure',
  'update',
  'source',
  'hold',
  'resume',
  'publish-hosted-archive',
  'release-history',
]);

export const ProjectReleaseCommands: ReadonlySet<string> = new Set([
  'release',
  'releases',
  'rollback',
  'setup',
  'bind',
  'explain',
  'check',
  'deploy',
  'launch-diff',
]);

const ProjectWorkspaceCommands: ReadonlySet<string> = new Set([
  'doctor',
  'doc',
  'quality',
  'verify',
  'land',
  'installable',
]);

/**
 * The first release with a workspace command that came later than the others. A project with an older DevKit has
 * nothing of its own to answer with, so the command stays here.
 */
const WorkspaceCommandSince: Readonly<Record<string, string>> = { doc: '0.336.0' };

/** The release a DevKit names itself by; a build made before that release counts as the release. */
const releaseIn = (text: string): string | null =>
  /\d+\.\d+\.\d+/u.exec(text)?.[0] ?? null;

function extractWorkspaceCandidatePaths(
  subcommand: string,
  args: readonly string[],
  cwd: string,
): string[] {
  const candidates: string[] = [];
  const push = (raw: string) => {
    const resolved = path.resolve(cwd, raw);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  if (subcommand === 'doctor') {
    if (args[0] === '--backlogs' || args[0] === '--run-queue') {
      for (const arg of args.slice(1)) {
        if (!arg.startsWith('-')) push(arg);
      }
    } else {
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (!arg) continue;
        if (arg === '--suite') {
          i += 1;
          continue;
        }
        if (!arg.startsWith('-')) {
          push(arg);
          break;
        }
      }
    }
  } else if (subcommand === 'quality') {
    let sawOperation = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (!arg) continue;
      if (arg === '--root' || arg === '--cwd') {
        const next = args[i + 1];
        if (next && !next.startsWith('-')) {
          push(next);
          i += 1;
        }
        continue;
      }
      if (arg.startsWith('-')) continue;
      if (!sawOperation) {
        sawOperation = true;
        continue;
      }
      push(arg);
    }
  } else if (subcommand === 'doc') {
    for (const arg of args.slice(1)) {
      if (!arg.startsWith('-')) push(arg);
    }
  } else if (subcommand === 'land') {
    for (let i = 0; i < args.length; i += 1) {
      const next = args[i + 1];
      if (args[i] === '--checkout' && next && !next.startsWith('-')) push(next);
    }
  } else if (subcommand === 'verify') {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--gate') {
        const next = args[i + 1];
        if (next && !next.startsWith('-')) {
          push(next);
        }
      }
    }
  }
  push(cwd);
  return candidates;
}

async function resolveProjectManifestFromDir(
  candidatePath: string,
): Promise<string | null> {
  let baseDir = candidatePath;
  try {
    const info = await stat(candidatePath);
    if (!info.isDirectory()) baseDir = path.dirname(candidatePath);
  } catch {
    // tolerates: non-existent CLI tokens are skipped when probing candidate workspace directories.
    return null;
  }
  try {
    return Bun.resolveSync('stitchdevkit/package.json', baseDir);
  } catch {
    // tolerates: stitchdevkit may be installed inside a release subdirectory rather than at baseDir.
  }
  try {
    // load-on-demand: only a command that belongs to a project looks for its declaration.
    const { findReleaseProject } = await loadOnDemand(
      () => import('../runner/release-runner-bin.ts'),
    );
    const located = await findReleaseProject(baseDir);
    return Bun.resolveSync(
      'stitchdevkit/package.json',
      path.dirname(located.declaration),
    );
  } catch {
    // tolerates: directory without a release declaration or installed stitchdevkit stays in host binary.
    return null;
  }
}

async function resolveDelegatedManifestPath(input: {
  readonly cwd: string;
  readonly subcommand: string;
  readonly args: readonly string[];
}): Promise<string | null> {
  if (ProjectWorkspaceCommands.has(input.subcommand)) {
    if (input.subcommand === 'verify' && input.args.includes('--signed-release')) {
      return null;
    }
    /* The processes and the hosts it releases to are the machine's, not the project's. */
    if (
      input.subcommand === 'doctor' &&
      (input.args[0] === '--processes' || input.args[0] === '--release-hosts')
    )
      return null;
    for (const candidate of extractWorkspaceCandidatePaths(
      input.subcommand,
      input.args,
      input.cwd,
    )) {
      const manifestPath = await resolveProjectManifestFromDir(candidate);
      if (manifestPath !== null) return manifestPath;
    }
    return null;
  }
  if (!ProjectReleaseCommands.has(input.subcommand) && input.subcommand !== 'env') {
    return null;
  }
  // load-on-demand: only a command that belongs to a project looks for its declaration.
  const { findReleaseProject } = await loadOnDemand(
    () => import('../runner/release-runner-bin.ts'),
  );
  let located: { projectRoot: string; declaration: string };
  try {
    located = await findReleaseProject(input.cwd);
  } catch {
    // tolerates: no release declaration in cwd; stay in compiled binary (e.g. standalone `env --file`).
    return null;
  }
  try {
    return Bun.resolveSync(
      'stitchdevkit/package.json',
      path.dirname(located.declaration),
    );
  } catch {
    // tolerates: release declaration directory without installed stitchdevkit stays in compiled binary.
    return null;
  }
}

/**
 * When a standalone compiled `devkit` binary (`$bunfs`) runs a project command inside a checkout
 * with its own installed `stitchdevkit`, delegate to that project's `bin.devkit` via `bun`.
 *
 * A check of the project's older DevKit says so first: without the line its green cannot be told from a green of
 * this one, and a rule or a correction that is installed on the machine looks as if it did not work.
 */
export async function tryDelegateCompiledToProjectDevkit(input: {
  readonly cwd: string;
  readonly subcommand: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stderr: (text: string) => void;
}): Promise<{ delegated: boolean; exitCode?: number }> {
  const env = input.env ?? Bun.env;
  if (!Bun.main.includes('$bunfs')) return { delegated: false };
  if (env[DEVKIT_HOST_DELEGATED_ENVIRONMENT] === '1') return { delegated: false };
  const manifestPath = await resolveDelegatedManifestPath(input);
  if (manifestPath === null) return { delegated: false };
  let realProjectPkg: string;
  let realBin: string;
  let theirs: string | null;
  try {
    // load-on-demand: only a delegated call reads the manifest of the project.
    const { z } = await loadOnDemand(() => import('zod'));
    const delegatedPackageManifestSchema = z.looseObject({
      name: z.string(),
      version: z.string().optional(),
      bin: z.record(z.string(), z.string()).optional(),
    });
    realProjectPkg = await realpath(path.dirname(manifestPath));
    const parsed = delegatedPackageManifestSchema.safeParse(
      JSON.parse(await readFile(path.join(realProjectPkg, 'package.json'), 'utf8')),
    );
    const binRel = parsed.success ? parsed.data.bin?.devkit : undefined;
    if (!parsed.success || parsed.data.name !== 'stitchdevkit' || !binRel) {
      return { delegated: false };
    }
    theirs = releaseIn(parsed.data.version ?? '');
    const since = WorkspaceCommandSince[input.subcommand];
    if (since !== undefined && theirs !== null && Bun.semver.order(theirs, since) < 0)
      return { delegated: false };
    const candidate = path.resolve(realProjectPkg, binRel);
    await lstat(candidate);
    realBin = await realpath(candidate);
    const binStat = await stat(realBin);
    if (!binStat.isFile() || !isStrictlyInside(realProjectPkg, realBin)) {
      return { delegated: false };
    }
  } catch {
    // tolerates: unreadable or invalid workspace stitchdevkit manifest falls back to host binary.
    return { delegated: false };
  }
  const bunExecutable = Bun.which('bun');
  if (!bunExecutable) return { delegated: false };
  // load-on-demand: only a delegated call starts a process.
  const [
    { ambientEnvironmentWithoutInspector, signalExitStatus },
    { runTerminalCommand, TerminalCommandSignal },
    { devkitVersion },
  ] = await Promise.all([
    loadOnDemand(() => import('../../../src/command.ts')),
    loadOnDemand(() => import('../../../src/terminal-command.ts')),
    loadOnDemand(() => import('../../../src/devkit-version.ts')),
  ]);
  const own = releaseIn(devkitVersion());
  if (
    ProjectWorkspaceCommands.has(input.subcommand) &&
    theirs !== null &&
    own !== null &&
    Bun.semver.order(theirs, own) < 0
  )
    input.stderr(
      `→ devkit ${input.subcommand} runs as DevKit ${theirs} of this project; this machine has ${own}, whose newer rules and fixes come with an update of the project\n`,
    );
  try {
    const exitCode = await runTerminalCommand({
      argv: [bunExecutable, '--no-env-file', realBin, input.subcommand, ...input.args],
      cwd: input.cwd,
      environment: ambientEnvironmentWithoutInspector(
        { [DEVKIT_HOST_DELEGATED_ENVIRONMENT]: '1' },
        env,
      ),
    });
    return { delegated: true, exitCode };
  } catch (error) {
    if (error instanceof TerminalCommandSignal) {
      return { delegated: true, exitCode: signalExitStatus(error.signal) };
    }
    throw error;
  }
}

/**
 * The `devkit` installed on the machine, when this is the one of a project's `node_modules` that hides
 * it on `PATH` (under `bun run` and `bun x`); `null` when this is the machine's own or there is none.
 */
async function machineDevkitBehindPackage(
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  if (Bun.main.includes('$bunfs')) return null;
  if (!Bun.main.split(path.sep).includes('node_modules')) return null;
  const realSelf = await realpath(Bun.main).catch(
    // tolerates: unresolved entrypoint path falls back to literal Bun.main comparison.
    () => Bun.main,
  );
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (dir.split(path.sep).includes('node_modules')) continue;
    const candidate = path.join(dir, 'devkit');
    try {
      await lstat(candidate);
      const realCandidate = await realpath(candidate);
      if (realCandidate === realSelf) continue;
      if (realCandidate.split(path.sep).includes('node_modules')) continue;
      const binStat = await stat(realCandidate);
      if (!binStat.isFile() || (binStat.mode & 0o111) === 0) continue;
      /* Preserve the PATH symlink path (e.g. /usr/local/bin/devkit) as argv[0] for multicall dispatch. */
      return candidate;
    } catch {
      // tolerates: missing, broken, or unreadable PATH entries are skipped when locating the host controller.
    }
  }
  return null;
}

/**
 * Node-controller commands go to the machine's `devkit` (for example under `bun run devkit:update`),
 * so updates run from the independent controller rather than from inside the `node_modules` tree
 * being replaced.
 */
export async function tryDelegatePackageBinToMachineDevkit(input: {
  readonly cwd: string;
  readonly subcommand: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<{ delegated: boolean; exitCode?: number }> {
  const env = input.env ?? Bun.env;
  if (env[DEVKIT_MACHINE_DELEGATED_ENVIRONMENT] === '1') return { delegated: false };
  if (!MachineControllerCommands.has(input.subcommand)) return { delegated: false };
  const targetBin = await machineDevkitBehindPackage(env);
  if (targetBin === null) return { delegated: false };
  // load-on-demand: only a delegated call starts a process.
  const [
    { ambientEnvironmentWithoutInspector, signalExitStatus },
    { runTerminalCommand, TerminalCommandSignal },
  ] = await Promise.all([
    loadOnDemand(() => import('../../../src/command.ts')),
    loadOnDemand(() => import('../../../src/terminal-command.ts')),
  ]);
  try {
    const exitCode = await runTerminalCommand({
      argv: [targetBin, input.subcommand, ...input.args],
      cwd: input.cwd,
      environment: ambientEnvironmentWithoutInspector(
        { [DEVKIT_MACHINE_DELEGATED_ENVIRONMENT]: '1' },
        env,
      ),
    });
    return { delegated: true, exitCode };
  } catch (error) {
    if (error instanceof TerminalCommandSignal) {
      return { delegated: true, exitCode: signalExitStatus(error.signal) };
    }
    throw error;
  }
}

/** The commands of the machine's line for run places. */
const RunLineCommands: ReadonlySet<string> = new Set(['run', 'queue']);

/**
 * Give a command of the run line to the `devkit` of the machine, in place of this process.
 *
 * The line is one for the machine, and the project's own DevKit is whatever its lockfile names. With
 * each run asking by the rules of its project, an update of the machine changed the order for none of
 * them: a lint of a minute stood behind checks of half an hour long after the machine knew better.
 *
 * Returns when this process keeps the command: no machine `devkit`, one older than the project's (it
 * may not know an option), or a run inside a place that is held already, which stands in no line.
 */
export async function becomeMachineRunLine(input: {
  readonly subcommand: string;
  readonly args: readonly string[];
}): Promise<void> {
  const env = Bun.env;
  if (!RunLineCommands.has(input.subcommand)) return;
  if (env[NODE_RUN_ENVIRONMENT] || env[NODE_RUN_QUEUE_ENVIRONMENT]) return;
  /* A run that slept stands in the line already, and would lose its place with the files it holds. */
  if (env[RUN_REST_ENVIRONMENT]) return;
  const machine = await machineDevkitBehindPackage(env);
  if (machine === null) return;
  // load-on-demand: only a project's DevKit on a machine with its own asks which is newer.
  const [
    { ambientEnvironmentWithoutInspector, commandText, runFiniteCommand },
    { devkitVersion },
  ] = await Promise.all([
    loadOnDemand(() => import('../../../src/command.ts')),
    loadOnDemand(() => import('../../../src/devkit-version.ts')),
  ]);
  const asked = await runFiniteCommand({
    argv: [machine, '--version'],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4_096 } },
    timeoutMs: 10_000,
  }).catch(() => null); // tolerates: a program that cannot be asked is not given the command.
  if (asked?.exitCode !== 0) return;
  const theirs = releaseIn(commandText(asked, 'stdout', { trim: true }));
  const own = releaseIn(devkitVersion());
  if (theirs === null || own === null || Bun.semver.order(theirs, own) < 0) return;
  process.execve?.(machine, [machine, input.subcommand, ...input.args], { ...env });
}
