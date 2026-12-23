import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { devkitVersion } from '../../../src/devkit-version.ts';
import { fileState } from '../../../src/doctor-schema.ts';
import { verifyInstalledRelease } from '../../../src/installed-release.ts';
import { InstalledReleaseRefusal } from '../../../src/installed-release-refusal.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { devkitPackageRoot, isVirtualPackageRoot } from '../../../src/package-root.ts';
import {
  RELEASE_PROJECT_MODULES,
  RELEASE_RUNNER_PATH,
  resolveReleaseProjectModule,
} from '../../../src/release-project-modules.ts';
import { releaseDeclarationOf } from '../app/app-module.ts';
import { extractEnvironmentFlag, targetEnvironmentOf } from '../app/release-env-flag.ts';
import { runReleaseProjectCommand } from '../release/project-command.ts';
import {
  offlineReleaseCommandHelp,
  offlineReleaseSubcommandHelp,
} from '../release/project-command-usage.ts';
import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import type { ReleaseNodeBindingContext } from '../release/project-node-binding.ts';
import { releaseProfileImportRefusal } from '../release/release-profile-removal.ts';
import {
  type DevkitReleasePinVerification,
  isCanonicalGeneratedReleaseDeployConfig,
  tryDelegateDualInstalledDevkitRelease,
} from './release-runner-delegation.ts';

/** A refusal of `devkit-release` before any command runs, by its code. */
export class ReleaseRunnerRefusal extends Error {
  constructor(
    readonly code:
      | 'release-declaration-missing'
      | 'release-project-install-required'
      | 'release-runner-file-present'
      | 'release-runner-deploy-config-exported'
      | 'release-runner-devkit-mismatch',
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'ReleaseRunnerRefusal';
  }
}

/**
 * The project a command runs for: the nearest directory, from `cwd` up, that holds a release
 * declaration, and that declaration. A package script runs in its package's root, and an operator
 * may stand in a subdirectory of it.
 */
export async function findReleaseProject(
  cwd: string,
): Promise<{ projectRoot: string; declaration: string }> {
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    const resolved = await resolveReleaseProjectModule(directory);
    if (resolved.status === 'found')
      return {
        projectRoot: directory,
        declaration: path.join(directory, resolved.module),
      };
    if (resolved.status === 'invalid')
      throw new ReleaseRunnerRefusal(
        'release-declaration-missing',
        `package.json stitchdevkit.releaseModule (${resolved.configured}) in ${directory} is invalid: ${resolved.reason}`,
      );
    if (path.dirname(directory) === directory)
      throw new ReleaseRunnerRefusal(
        'release-declaration-missing',
        `no ${RELEASE_PROJECT_MODULES.join(' or ')} in ${path.resolve(cwd)} or above it: devkit-release generates the runner from the project's declaration`,
      );
  }
}

/**
 * A project with a runner file of its own runs that file: two entries into one release would run
 * whichever was typed, and the runner file may do more than hand the declaration over.
 */
export async function assertNoRunnerFile(
  projectRoot: string,
  declaration?: string,
): Promise<void> {
  const candidates = [path.join(projectRoot, RELEASE_RUNNER_PATH)];
  if (declaration !== undefined) {
    const beside = path.join(path.dirname(declaration), 'runner.ts');
    if (!candidates.includes(beside)) candidates.push(beside);
  }
  for (const runnerFile of candidates) {
    if ((await fileState(runnerFile)).status === 'absent') continue;
    const relativeRunner = path.relative(projectRoot, runnerFile).replaceAll('\\', '/');
    throw new ReleaseRunnerRefusal(
      'release-runner-file-present',
      `${relativeRunner} is the release runner of this project; run it with \`bun ${relativeRunner} <command>\`, or remove it to release from the declaration alone`,
    );
  }
}

const InstalledManifestSchema = z.object({ version: z.string() }).loose();

/**
 * The DevKit that runs the command is the DevKit the declaration imports, and it is the version
 * the project pins.
 *
 * The runner is bundled from the declaration, so the declaration's installation is what the node
 * executes, while every check before the bundle runs in the installation of this command. Two
 * installations of one version are still two copies of every module (schemas, the held run, the
 * launcher's caches); two versions are a release built by one DevKit and judged by another. And an
 * installation that is not the pinned version is a lockfile nobody installed.
 */
export async function assertReleaseRunnerDevkit(input: {
  projectRoot: string;
  declaration: string;
  packageRoot?: string;
  version?: string;
  verify?: (root: string) => Promise<DevkitReleasePinVerification>;
}): Promise<void> {
  const rawPackageRoot = input.packageRoot ?? devkitPackageRoot;
  const standaloneHost = isVirtualPackageRoot(rawPackageRoot);
  const version = input.version ?? devkitVersion();
  let manifest: string;
  try {
    manifest = Bun.resolveSync(
      'stitchdevkit/package.json',
      path.dirname(input.declaration),
    );
  } catch (cause) {
    const relativeDeclaration = path.relative(input.projectRoot, input.declaration);
    const reason = cause instanceof Error ? cause.message : String(cause);
    if (standaloneHost) {
      throw new ReleaseRunnerRefusal(
        'release-project-install-required',
        `${relativeDeclaration} requires installed project dependencies (${reason}); standalone devkit ${version} cannot execute project release declarations without node_modules — run \`bun install\` in ${input.projectRoot} first`,
      );
    }
    const packageRoot = await realpath(rawPackageRoot);
    throw new ReleaseRunnerRefusal(
      'release-runner-devkit-mismatch',
      `${relativeDeclaration} resolves no stitchdevkit (${reason}), and devkit-release ${version} runs from ${packageRoot}: install stitchdevkit where the declaration imports it`,
    );
  }
  const declared = await realpath(path.dirname(manifest));
  if (standaloneHost) {
    throw new ReleaseRunnerRefusal(
      'release-project-install-required',
      `standalone devkit ${version} cannot execute ${path.relative(input.projectRoot, input.declaration)} directly from its bundled binary; ensure \`bun\` is on PATH or run the project's installed stitchdevkit from ${declared}`,
    );
  }
  const packageRoot = await realpath(rawPackageRoot);
  if (declared !== packageRoot) {
    const declaredVersion = InstalledManifestSchema.safeParse(
      JSON.parse(await readFile(path.join(declared, 'package.json'), 'utf8')),
    );
    throw new ReleaseRunnerRefusal(
      'release-runner-devkit-mismatch',
      `the declaration imports stitchdevkit ${declaredVersion.success ? declaredVersion.data.version : '(version unreadable)'} from ${declared}, and devkit-release ${version} runs from ${packageRoot}: keep one installation (remove the other pin and its node_modules), or run the devkit-release of the installation the declaration imports`,
    );
  }
  let pinned: { version: string };
  try {
    pinned = await (input.verify ?? ((root) => verifyInstalledRelease({ root })))(
      input.projectRoot,
    );
  } catch (cause) {
    if (!(cause instanceof InstalledReleaseRefusal)) throw cause;
    throw new ReleaseRunnerRefusal(
      'release-runner-devkit-mismatch',
      `the installed stitchdevkit ${version} cannot be held to the project's pin (${cause.code}: ${cause.message})`,
    );
  }
  if (pinned.version !== version)
    throw new ReleaseRunnerRefusal(
      'release-runner-devkit-mismatch',
      `the project pins stitchdevkit ${pinned.version}, and the installed one that runs is ${version}: run \`bun install\``,
    );
}

/**
 * `devkit-release <command>`: the release runner of a project that keeps nothing but its
 * declaration. It finds the declaration, holds the DevKit it imports to this one and to the pin,
 * and hands the declaration, its hooks and the arguments to `runReleaseProjectCommand`, with the
 * runner generated from the declaration in place of a runner file.
 */
export async function runDevkitRelease(input: {
  cwd: string;
  args: string[];
  /** This program, which runs the generated runner again under the node's run place. */
  program: string;
  /** Where the usage goes; standard output by default. */
  write?: (line: string) => void;
  /** Where the deployment binding lives and how the bound node is read; the machine's own by default. */
  node?: ReleaseNodeBindingContext;
  devkit?: Omit<
    Parameters<typeof assertReleaseRunnerDevkit>[0],
    'projectRoot' | 'declaration'
  >;
}): Promise<void> {
  const offlineHelp = offlineReleaseCommandHelp(input.args, 'devkit release');
  if (offlineHelp !== null) {
    (input.write ?? console.log)(offlineHelp);
    return;
  }
  const { projectRoot, declaration } = await findReleaseProject(input.cwd);
  await assertNoRunnerFile(projectRoot, declaration);
  const delegation = await tryDelegateDualInstalledDevkitRelease({
    cwd: input.cwd,
    projectRoot,
    declaration,
    args: input.args,
    ...input.devkit,
  });
  if (delegation.delegated) {
    if (delegation.exitCode !== undefined && delegation.exitCode !== 0) {
      process.exitCode = delegation.exitCode;
    }
    return;
  }
  await assertReleaseRunnerDevkit({ projectRoot, declaration, ...input.devkit });
  /* The declaration's path is known only here, at run time, and only after the DevKit it imports is held to this one. */
  const profileReader = releaseProfileImportRefusal(await readFile(declaration, 'utf8'));
  if (profileReader) throw profileReader;
  const extractedEnv = extractEnvironmentFlag(input.args);
  // load-on-demand: the path of the declaration is known only now.
  const rawModule: ReleaseProjectDeclaration = await loadOnDemand(
    () => import(declaration),
  );
  const [command = '', ...rest] = extractedEnv.args;
  const isHelpOrUsage =
    extractedEnv.error !== undefined ||
    command === '' ||
    command === '--help' ||
    command === '-h' ||
    command === 'help' ||
    offlineReleaseSubcommandHelp(command, rest) !== null;
  const targetEnvironment = targetEnvironmentOf(extractedEnv);
  const module: ReleaseProjectDeclaration = isHelpOrUsage
    ? rawModule
    : await releaseDeclarationOf(
        rawModule,
        projectRoot,
        targetEnvironment !== undefined ? { environment: targetEnvironment } : {},
      );
  if (
    module.releaseDeployConfig !== undefined &&
    !(await isCanonicalGeneratedReleaseDeployConfig(
      module.releaseDeployConfig,
      declaration,
      projectRoot,
    ))
  )
    throw new ReleaseRunnerRefusal(
      'release-runner-deploy-config-exported',
      `${path.relative(projectRoot, declaration)} exports releaseDeployConfig, which names a runner file of its own; export managedApplicationRelease or staticSiteRelease, use the canonical runner.ts path beside the declaration, or keep the runner file`,
    );
  await runReleaseProjectCommand({
    declaration: module,
    projectRoot,
    args: input.args,
    generatedRunner: {
      declaration,
      program: input.program,
      ...(extractedEnv.error === undefined && extractedEnv.environment !== undefined
        ? { environment: extractedEnv.environment }
        : {}),
    },
    ...(input.write ? { write: input.write } : {}),
    ...(input.node ? { node: input.node } : {}),
  });
}
