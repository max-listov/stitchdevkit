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
export const MachineControllerCommands: ReadonlySet<string> = new Set([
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
  if (!ProjectReleaseCommands.has(input.subcommand) && input.subcommand !== 'env') {
    return { delegated: false };
  }
  const { findReleaseProject } = await loadOnDemand(
    () => import('../runner/release-runner-bin.ts'),
  );
  let located: { projectRoot: string; declaration: string };
  try {
    located = await findReleaseProject(input.cwd);
  } catch {
    // tolerates: no release declaration in cwd; stay in compiled binary (e.g. standalone `env --file`).
    return { delegated: false };
  }
  let manifestPath: string;
  try {
    manifestPath = Bun.resolveSync(
      'stitchdevkit/package.json',
      path.dirname(located.declaration),
    );
  } catch {
    return { delegated: false };
  }
  let realProjectPkg: string;
  let realBin: string;
  try {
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
    return { delegated: false };
  }
  const bunExecutable = Bun.which('bun');
  if (!bunExecutable) return { delegated: false };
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
      targetBin = realCandidate;
      break;
    } catch {
      // tolerates: missing, broken, or unreadable PATH entries are skipped when locating the host controller.
    }
  }
  if (!targetBin) return { delegated: false };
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
