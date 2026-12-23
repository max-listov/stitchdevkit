import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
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
  'quality',
  'verify',
  'land',
  'installable',
]);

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
 */
export async function tryDelegateCompiledToProjectDevkit(input: {
  readonly cwd: string;
  readonly subcommand: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<{ delegated: boolean; exitCode?: number }> {
  const env = input.env ?? Bun.env;
  if (!Bun.main.includes('$bunfs')) return { delegated: false };
  if (env[DEVKIT_HOST_DELEGATED_ENVIRONMENT] === '1') return { delegated: false };
  const manifestPath = await resolveDelegatedManifestPath(input);
  if (manifestPath === null) return { delegated: false };
  let realProjectPkg: string;
  let realBin: string;
  try {
    // load-on-demand: only a delegated call reads the manifest of the project.
    const { z } = await loadOnDemand(() => import('zod'));
    const delegatedPackageManifestSchema = z.looseObject({
      name: z.string(),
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
  ] = await Promise.all([
    loadOnDemand(() => import('../../../src/command.ts')),
    loadOnDemand(() => import('../../../src/terminal-command.ts')),
  ]);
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
 * When a project's `node_modules/.bin/devkit` shadows the machine-installed `devkit` binary on
 * `PATH` (for example under `bun run devkit:update`), forward node-controller commands to the
 * first non-`node_modules` `devkit` executable on `PATH` so updates run from the independent
 * controller rather than from inside the `node_modules` tree being replaced.
 */
export async function tryDelegatePackageBinToMachineDevkit(input: {
  readonly cwd: string;
  readonly subcommand: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<{ delegated: boolean; exitCode?: number }> {
  const env = input.env ?? Bun.env;
  if (Bun.main.includes('$bunfs')) return { delegated: false };
  if (!Bun.main.split(path.sep).includes('node_modules')) return { delegated: false };
  if (env[DEVKIT_MACHINE_DELEGATED_ENVIRONMENT] === '1') return { delegated: false };
  if (!MachineControllerCommands.has(input.subcommand)) return { delegated: false };

  const realSelf = await realpath(Bun.main).catch(
    // tolerates: unresolved entrypoint path falls back to literal Bun.main comparison.
    () => Bun.main,
  );
  const pathEntries = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  let targetBin: string | null = null;
  for (const dir of pathEntries) {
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
      targetBin = candidate;
      break;
    } catch {
      // tolerates: missing, broken, or unreadable PATH entries are skipped when locating the host controller.
    }
  }
  if (!targetBin) return { delegated: false };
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
