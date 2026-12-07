import path from 'node:path';
import { RELEASE_ARTIFACT_DIRECTORY } from '../../../src/accountability/schemas.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { RELEASE_RUNNER_PATH } from '../../../src/release-project-modules.ts';
import {
  buildReleaseArtifact,
  RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY,
} from '../artifact/bundle.ts';
import {
  assertRunnerEntrypointInsideProject,
  isSameOrAncestor,
  isStrictlyInside,
} from '../artifact/project-containment.ts';
import {
  defineReleaseDeployConfig,
  type GeneratedReleaseRunner,
  type ReleaseDeployConfig,
} from '../contract/deploy-config.ts';
import {
  DESKTOP_RELEASE_USAGE,
  runDesktopReleaseCommand,
} from '../desktop/desktop-release-command.ts';
import type { DesktopRelease } from '../desktop/desktop-release-declaration.ts';
import { runEpochCli } from '../epochs/repo-cli.ts';
import { runManagedApplicationFirstHostCommand } from '../managed-application/managed-application-first-host.ts';
import {
  adoptManagedApplicationRelease,
  type ManagedApplicationRelease,
} from '../managed-application/managed-application-release.ts';
import { ComponentGraphSchema } from '../plan/component-plan.ts';
import { type ReleaseCliObserver, runDeployCli } from '../runner/deploy.ts';
import { isCanonicalGeneratedReleaseDeployConfigSync } from '../runner/release-runner-delegation.ts';
import { releaseRunnerProgram } from '../runner/release-runner-program.ts';
import { ReleaseUsageError } from '../runner/release-usage-error.ts';
import { isReleaseEngineCommand, runReleaseEngineCli } from '../runner/runner.ts';
import {
  deployNeedsNodeRunPlace,
  withRunnerNodeRunPlace,
} from '../runner/runner-run-place.ts';
import { runStaticSiteFirstHostCommand } from '../static-site/static-site-first-host.ts';
import type { StaticSiteRelease } from '../static-site/static-site-release.ts';
import type { ReleaseCommandResult } from './result-schema.ts';

/** The entry the node executes, relative to the project root: the file that calls this module. */

/** Optional overrides for a project that keeps more than one release runner. */
interface ReleaseDeployConfigOptions {
  /** Project-relative path of the runner entrypoint; defaults to `scripts/release/runner.ts`. */
  runner?: string | undefined;
  /** Artifact output directory (absolute or relative to `projectRoot`). */
  artifactRoot?: string | undefined;
  /**
   * The project keeps no runner file: the runner is generated from this declaration at the
   * canonical runner path beside it, and this program runs it again. `devkit-release` passes it.
   */
  generatedRunner?: GeneratedReleaseRunner | undefined;
}

function resolveRunnerPath(
  projectRoot: string,
  runner: string | undefined,
): { normalized: string; entrypoint: string } {
  if (runner === undefined) {
    return {
      normalized: RELEASE_RUNNER_PATH,
      entrypoint: path.resolve(projectRoot, RELEASE_RUNNER_PATH),
    };
  }
  if (
    runner.trim() === '' ||
    runner.endsWith('/') ||
    runner.endsWith('\\') ||
    path.isAbsolute(runner) ||
    path.win32.isAbsolute(runner) ||
    runner.startsWith('/') ||
    runner.startsWith('\\')
  ) {
    throw new Error(
      `Release runner must be a non-empty relative path inside the project: ${runner}`,
    );
  }
  const posixRunner = runner.replaceAll('\\', '/');
  if (posixRunner.split('/').includes('..')) {
    throw new Error(
      `Release runner must stay inside the project without '..' segments: ${runner}`,
    );
  }
  const normalized = path.posix.normalize(posixRunner);
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(
      `Release runner must be a non-empty relative path inside the project: ${runner}`,
    );
  }
  const resolvedRoot = path.resolve(projectRoot);
  const entrypoint = path.resolve(resolvedRoot, normalized);
  if (!isStrictlyInside(resolvedRoot, entrypoint)) {
    throw new Error(`Release runner must stay inside the project: ${runner}`);
  }
  return { normalized, entrypoint };
}

function resolveArtifactRoot(
  projectRoot: string,
  normalizedRunner: string,
  explicitArtifactRoot: string | undefined,
): string {
  const resolvedProjectRoot = path.resolve(projectRoot);
  const defaultArtifactRoot = path.join(resolvedProjectRoot, RELEASE_ARTIFACT_DIRECTORY);
  const deploymentsRoot = path.join(
    defaultArtifactRoot,
    RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY,
  );
  if (explicitArtifactRoot !== undefined) {
    if (explicitArtifactRoot.trim() === '') {
      throw new Error('Release artifactRoot must be a non-empty path');
    }
    const resolved = path.resolve(resolvedProjectRoot, explicitArtifactRoot);
    if (isSameOrAncestor(resolved, resolvedProjectRoot)) {
      throw new Error(
        `Release artifactRoot cannot be the project root or an ancestor of it: ${explicitArtifactRoot}`,
      );
    }
    if (resolved === deploymentsRoot) {
      throw new Error(
        `Release artifactRoot cannot be the shared deployments directory: ${explicitArtifactRoot}`,
      );
    }
    if (normalizedRunner !== RELEASE_RUNNER_PATH && resolved === defaultArtifactRoot) {
      throw new Error(
        `Non-default release runner cannot use the root ${RELEASE_ARTIFACT_DIRECTORY} directory: ${explicitArtifactRoot}`,
      );
    }
    if (
      isStrictlyInside(defaultArtifactRoot, resolved) &&
      !isStrictlyInside(deploymentsRoot, resolved)
    ) {
      throw new Error(
        `Release artifactRoot inside ${RELEASE_ARTIFACT_DIRECTORY} must live under ${RELEASE_ARTIFACT_DIRECTORY}/${RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY}/<name>: ${explicitArtifactRoot}`,
      );
    }
    return resolved;
  }
  if (normalizedRunner === RELEASE_RUNNER_PATH) {
    return defaultArtifactRoot;
  }
  const basename = path.posix.basename(
    normalizedRunner,
    path.posix.extname(normalizedRunner),
  );
  const stem =
    basename
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'runner';
  const digest = sha256Hex(normalizedRunner).slice(0, 8);
  return path.join(deploymentsRoot, `${stem}-${digest}`);
}

/** What a project's declaration module exports; either form is enough. */
export interface ReleaseProjectDeclaration {
  managedApplicationRelease?: ManagedApplicationRelease;
  /** A site of files: the same derivation, for a release that runs nothing. */
  staticSiteRelease?: StaticSiteRelease;
  releaseDeployConfig?: ReleaseDeployConfig;
  /** A desktop application this project signs, notarizes and publishes from the operator's Mac. */
  desktopRelease?: DesktopRelease;
  /**
   * What the project checks before `deploy` starts, with the deploy's own arguments: a binary the
   * checkout must hold, a credential the release will need. Throwing refuses the deploy.
   */
  beforeDeploy?: (input: {
    args: readonly string[];
    projectRoot: string;
  }) => void | Promise<void>;
  /**
   * What the project does once a deploy has succeeded and been verified: publish its CLI, tell a
   * search engine. The release already stands; throwing makes the command exit 1 with its message.
   * A step that must not fail the run catches its own error.
   */
  afterVerifiedDeploy?: (input: {
    result: ReleaseCommandResult;
    projectRoot: string;
  }) => Promise<void>;
  /**
   * Terminal observer for `deploy`: called once with the exact terminal result and, for a release
   * this operator ran against the node, its concluded transition. Fail-open: a failure is recorded
   * in `result.observers.hook` (or logged on non-direct runs), never raised.
   */
  deployObserver?: ReleaseCliObserver;
}

/**
 * The deploy configuration a declaration implies.
 *
 * A managed application says what it runs; where its artifacts are built, which
 * file the node executes and that a bare deploy is direct are the same for every
 * such project, so they are derived here instead of being copied into each one.
 * A declaration that exports a full `releaseDeployConfig` keeps it: what it
 * wrote wins.
 */
export function releaseDeployConfigOf(
  declaration: ReleaseProjectDeclaration,
  projectRoot: string,
  options?: ReleaseDeployConfigOptions,
): ReleaseDeployConfig {
  if (declaration.releaseDeployConfig) {
    if (options?.runner !== undefined || options?.artifactRoot !== undefined) {
      throw new Error(
        'Release declaration already exports releaseDeployConfig and cannot be combined with runner or artifactRoot overrides, nor with a runner generated from the declaration',
      );
    }
    if (options?.generatedRunner !== undefined) {
      if (
        !isCanonicalGeneratedReleaseDeployConfigSync(
          declaration.releaseDeployConfig,
          options.generatedRunner.declaration,
          projectRoot,
        )
      ) {
        throw new Error(
          'Release declaration already exports releaseDeployConfig and cannot be combined with runner or artifactRoot overrides, nor with a runner generated from the declaration',
        );
      }
      return defineReleaseDeployConfig({
        ...declaration.releaseDeployConfig,
        generatedRunner: options.generatedRunner,
      });
    }
    return declaration.releaseDeployConfig;
  }
  if (declaration.managedApplicationRelease && declaration.staticSiteRelease)
    throw new Error(
      'the release declaration exports both managedApplicationRelease and staticSiteRelease: one runner releases one project, and a site beside an application is a project of its own',
    );
  const release = declaration.managedApplicationRelease ?? declaration.staticSiteRelease;
  if (!release) {
    throw new Error(
      'the release declaration exports none of managedApplicationRelease, staticSiteRelease and releaseDeployConfig',
    );
  }
  if (options?.generatedRunner !== undefined && options.runner !== undefined)
    throw new Error(
      'a runner generated from the declaration takes the canonical runner path; it cannot be combined with a runner override',
    );
  const generatedRunnerRelative =
    options?.generatedRunner === undefined
      ? undefined
      : path
          .relative(
            path.resolve(projectRoot),
            path.join(path.dirname(options.generatedRunner.declaration), 'runner.ts'),
          )
          .replaceAll('\\', '/');
  const { normalized, entrypoint } = resolveRunnerPath(
    projectRoot,
    generatedRunnerRelative ?? options?.runner,
  );
  const artifactRoot =
    options?.generatedRunner !== undefined && options.artifactRoot === undefined
      ? path.join(path.resolve(projectRoot), RELEASE_ARTIFACT_DIRECTORY)
      : resolveArtifactRoot(projectRoot, normalized, options?.artifactRoot);
  return defineReleaseDeployConfig({
    project: release.project,
    projectRoot,
    artifactRoot,
    runnerEntrypoint: entrypoint,
    ...(options?.generatedRunner ? { generatedRunner: options.generatedRunner } : {}),
    componentGraph: ComponentGraphSchema.parse(release.componentGraph),
    transport: { default: 'direct' },
    ...(declaration.managedApplicationRelease?.releaseTransition
      ? { releaseTransition: declaration.managedApplicationRelease.releaseTransition }
      : {}),
    ...(declaration.staticSiteRelease
      ? {
          siteAddresses: {
            retiredAddresses: declaration.staticSiteRelease.declaration.retiredAddresses,
          },
        }
      : {}),
  });
}

function requireRelease(
  declaration: ReleaseProjectDeclaration,
  command: string,
): ManagedApplicationRelease {
  const release = declaration.managedApplicationRelease;
  if (!release) {
    throw new Error(
      `${command} needs a managed application: export managedApplicationRelease`,
    );
  }
  return release;
}

/**
 * Every release command of a project, from the one runner it keeps.
 *
 * A managed application used to carry five more files beside its declaration —
 * a deploy entry, a bundle entry, a deploy configuration, an adoption entry and
 * a first-host entry — each a line or two handing the declaration to a DevKit
 * function. The runner does that for all of them: `deploy`, `bundle`, `adopt`,
 * `first-host` and `epoch` (`status`, `check`, `context`, `open`, `due`, `init`
 * over the project's epoch journals) are the operator's commands, and every other
 * command — `gate`, `check`, `explain` and what the node runs —
 * goes to the engine as before. The runner stays because the node executes a
 * bundle that must import the declaration statically, and its directory is what
 * marks a change as a change to the release control plane.
 */
export async function runReleaseProjectCommand(input: {
  declaration: ReleaseProjectDeclaration;
  projectRoot: string;
  args: string[];
  runner?: string;
  artifactRoot?: string;
  /** Set by `devkit-release`: the project keeps no runner file, and DevKit generates it. */
  generatedRunner?: GeneratedReleaseRunner;
  write?: (line: string) => void;
  /** Where a refusal of the command line goes; standard error by default. */
  writeError?: (text: string) => void;
  /** The operator's deploy, engine and node run place; the real ones by default. */
  deps?: {
    deploy?: typeof runDeployCli;
    engine?: typeof runReleaseEngineCli;
    runPlace?: typeof withRunnerNodeRunPlace;
  };
}): Promise<void> {
  const write = input.write ?? console.log;
  const writeError = input.writeError ?? console.error;
  const { normalized: usageRunner } = resolveRunnerPath(input.projectRoot, input.runner);
  const usage = releaseProjectUsage(
    input.generatedRunner ? 'devkit-release' : `bun ${usageRunner}`,
  );
  const [command = ''] = input.args;
  if (command === '--help' || command === '-h' || command === 'help') {
    write(usage);
    return;
  }
  try {
    if (command === '') throw new ReleaseUsageError('name a command', usage);
    await dispatchReleaseProjectCommand({ ...input, usage });
  } catch (error) {
    /* A command line the runner cannot read is answered by its usage, not by a stack of DevKit. */
    if (!(error instanceof ReleaseUsageError)) throw error;
    writeError(`error: ${error.reason}\n\n${error.usage}`);
    process.exitCode = 2;
  }
}

/** The operator's commands, one line each: what `runner.ts --help` and a bare `runner.ts` print. */
function releaseProjectUsage(program: string): string {
  return [
    `Usage: ${program} <command> [options]`,
    '',
    '  explain      the resolved declaration and what this node can execute',
    '  check        gates and builds of the working tree, then what a deploy would refuse; check --help says more',
    '  bundle       build the runner bundle the node executes',
    '  adopt        read the installed package and the declaration of a managed application; writes nothing',
    '  first-host   read-only readiness of the node before the first release (--prepare creates bare repo and product registry)',
    '  deploy       release the committed HEAD; deploy --help lists its options',
    '               deploy verify, deploy --rollback <retained SHA>, deploy result, deploy cancel, deploy gc',
    '  epoch        observation epochs: status, check, context, open, due, init',
    '  desktop      prepare, verify, smoke and publish a signed and notarized Mac application; desktop --help lists its options',
    '  gate         run the declared gates of this checkout',
    '  release-run  run one engine command as a release run executes it on its node, for a fixture',
    '               that drives the engine on an isolated node: release-run deploy --sha <sha> …',
    '',
    'The other commands of the engine are the ones a node runs against its release root.',
  ].join('\n');
}

async function dispatchReleaseProjectCommand(input: {
  declaration: ReleaseProjectDeclaration;
  projectRoot: string;
  args: string[];
  runner?: string;
  artifactRoot?: string;
  generatedRunner?: GeneratedReleaseRunner;
  usage: string;
  write?: (line: string) => void;
  deps?: {
    deploy?: typeof runDeployCli;
    engine?: typeof runReleaseEngineCli;
    runPlace?: typeof withRunnerNodeRunPlace;
  };
}): Promise<void> {
  const { declaration, projectRoot } = input;
  const deployOptions: ReleaseDeployConfigOptions = {
    ...(input.runner !== undefined ? { runner: input.runner } : {}),
    ...(input.artifactRoot !== undefined ? { artifactRoot: input.artifactRoot } : {}),
    ...(input.generatedRunner !== undefined
      ? { generatedRunner: input.generatedRunner }
      : {}),
  };
  const [command = '', ...rest] = input.args;
  if (command === 'desktop') {
    if (!declaration.desktopRelease)
      throw new Error('desktop needs a desktop application: export desktopRelease');
    if (rest[0] === '--help' || rest[0] === '-h') {
      (input.write ?? console.log)(DESKTOP_RELEASE_USAGE);
      return;
    }
    await runDesktopReleaseCommand({
      release: declaration.desktopRelease,
      projectRoot,
      args: rest,
      ...(input.write ? { write: input.write } : {}),
    });
    return;
  }
  if (command === 'adopt') {
    const receipt = await adoptManagedApplicationRelease({
      release: requireRelease(declaration, 'adopt'),
      projectRoot,
    });
    (input.write ?? console.log)(JSON.stringify(receipt));
    return;
  }
  if (command === 'first-host' && declaration.staticSiteRelease) {
    const result = await runStaticSiteFirstHostCommand({
      config: releaseDeployConfigOf(declaration, projectRoot, deployOptions),
      args: rest,
      ...(input.write ? { write: input.write } : {}),
    });
    if (result.status !== 'ready') process.exitCode = 1;
    return;
  }
  if (command === 'first-host') {
    const result = await runManagedApplicationFirstHostCommand({
      release: requireRelease(declaration, 'first-host'),
      args: rest,
    });
    if (result.status !== 'ready') process.exitCode = 1;
    return;
  }
  const config = releaseDeployConfigOf(declaration, projectRoot, deployOptions);
  await assertRunnerEntrypointInsideProject(
    config.projectRoot,
    releaseRunnerProgram(config).graphRoot,
  );
  const runner = {
    runnerEntrypoint: config.runnerEntrypoint,
    ...(config.generatedRunner ? { generatedRunner: config.generatedRunner } : {}),
  };
  /*
   * `deploy` here is the operator's release of HEAD; the engine has a `deploy` of its own, the one a
   * release run executes on its node with `--sha`. A consumer's fixture that drives the real engine
   * on an isolated node (`rehearse`, `deploy --sha …`, `verify`) reaches it by naming it a release run.
   */
  if (command === 'release-run') {
    const [engineCommand = ''] = rest;
    if (!isReleaseEngineCommand(engineCommand))
      throw new ReleaseUsageError(
        `release-run needs an engine command, not ${JSON.stringify(engineCommand)}`,
        input.usage,
      );
    await (input.deps?.engine ?? runReleaseEngineCli)(
      config.project,
      config.projectRoot,
      rest,
      { runner },
    );
    return;
  }
  if (command === 'deploy') {
    const executeDeploy = async () => {
      await declaration.beforeDeploy?.({ args: rest, projectRoot });
      const result = await (input.deps?.deploy ?? runDeployCli)(
        config,
        rest,
        declaration.deployObserver,
      );
      if (
        declaration.afterVerifiedDeploy &&
        result?.command === 'deploy' &&
        result.status === 'succeeded'
      ) {
        try {
          await declaration.afterVerifiedDeploy({ result, projectRoot });
        } catch (error) {
          console.error(
            `after-verified-deploy failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          process.exitCode = 1;
        }
      }
    };
    if (deployNeedsNodeRunPlace(rest, config.transport?.default ?? 'direct')) {
      await (input.deps?.runPlace ?? withRunnerNodeRunPlace)({
        projectId: config.project.id,
        command: 'deploy',
        args: input.args,
        invocation: releaseRunnerProgram(config).invocation,
        action: executeDeploy,
      });
    } else {
      await executeDeploy();
    }
    return;
  }
  if (command === 'bundle') {
    await buildReleaseArtifact(config);
    return;
  }
  if (command === 'epoch') {
    process.exitCode = await runEpochCli({
      project: config.project,
      projectRoot,
      args: rest,
      ...(input.write ? { write: input.write } : {}),
    });
    return;
  }
  if (!isReleaseEngineCommand(command))
    throw new ReleaseUsageError(`unknown command: ${command}`, input.usage);
  await runReleaseEngineCli(config.project, config.projectRoot, input.args, { runner });
}
