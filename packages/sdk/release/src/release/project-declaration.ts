import path from 'node:path';
import { RELEASE_ARTIFACT_DIRECTORY } from '../../../src/accountability/schemas.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { RELEASE_RUNNER_PATH } from '../../../src/release-project-modules.ts';
import type { AppTreeSnapshot } from '../app/app-tree.ts';
import { isValidEnvironmentName } from '../app/release-env-flag.ts';
import { RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY } from '../artifact/bundle.ts';
import { isSameOrAncestor, isStrictlyInside } from '../artifact/project-containment.ts';
import {
  defineReleaseDeployConfig,
  type GeneratedReleaseRunner,
  type ReleaseDeployConfig,
} from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import type { DesktopRelease } from '../desktop/desktop-release-declaration.ts';
import type { ManagedApplicationRelease } from '../managed-application/managed-application-release.ts';
import { ComponentGraphSchema } from '../plan/component-plan.ts';
import type { ReleaseCliObserver } from '../runner/deploy.ts';
import { isCanonicalGeneratedReleaseDeployConfigSync } from '../runner/release-runner-delegation.ts';
import type { StaticSiteRelease } from '../static-site/static-site-release.ts';
import type { ReleaseCommandResult } from './result-schema.ts';

/*
 * What a project's declaration module exports, and the deploy configuration it implies. Every
 * project here is the repository half: the node it releases to is bound by the command that needs
 * it (`project-command-half.ts`).
 */

/** Optional overrides for a project that keeps more than one release runner. */
export interface ReleaseDeployConfigOptions {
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

export function resolveRunnerPath(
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
  generatedEnvironment?: string,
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
  if (generatedEnvironment !== undefined) {
    return generatedEnvironment !== 'production'
      ? path.join(deploymentsRoot, generatedEnvironment)
      : defaultArtifactRoot;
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
  /** The short declaration of `devkit.config.ts` (`defineApp`), expanded where it is loaded. */
  default?: unknown;
  /** A managed application, as its repository states it. */
  managedApplicationRelease?: ManagedApplicationRelease;
  /**
   * Set by the expansion of the short declaration, not by a module: what it read of the
   * repository, which the runner generated from it carries to the node.
   */
  appTree?: AppTreeSnapshot;
  /** A site of files: the same derivation, for a release that runs nothing. */
  staticSiteRelease?: StaticSiteRelease;
  /** A deploy configuration of a project's own, its project the repository half. */
  releaseDeployConfig?: ReleaseDeployConfig<RepositoryReleaseProject>;
  /** A desktop application this project signs, notarizes and publishes from the operator's Mac. */
  desktopRelease?: DesktopRelease;
  /**
   * What the project checks before `deploy` starts, with the deploy's own arguments: a binary the
   * checkout must hold, a credential the release will need. Throwing refuses the deploy.
   */
  beforeDeploy?: (input: {
    args: readonly string[];
    projectRoot: string;
    environment: string;
  }) => void | Promise<void>;
  /**
   * What the project does once a deploy has succeeded and been verified: publish its CLI, tell a
   * search engine. The release already stands; throwing makes the command exit 1 with its message.
   * A step that must not fail the run catches its own error.
   */
  afterVerifiedDeploy?: (input: {
    result: ReleaseCommandResult;
    projectRoot: string;
    environment: string;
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
): ReleaseDeployConfig<RepositoryReleaseProject> {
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
      const projectEnvironment = resolveReleaseObservationIdentity(
        declaration.releaseDeployConfig.project,
      )?.environment;
      const runnerEnvironment = options.generatedRunner.environment ?? projectEnvironment;
      return defineReleaseDeployConfig({
        ...declaration.releaseDeployConfig,
        generatedRunner: {
          ...options.generatedRunner,
          ...(runnerEnvironment !== undefined ? { environment: runnerEnvironment } : {}),
        },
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
  const projectEnvironment = resolveReleaseObservationIdentity(
    release.project,
  )?.environment;
  const generatedEnvironment =
    options?.generatedRunner?.environment ?? projectEnvironment;
  if (
    generatedEnvironment !== undefined &&
    !isValidEnvironmentName(generatedEnvironment)
  ) {
    throw new Error(
      `Invalid release environment: ${JSON.stringify(generatedEnvironment)}`,
    );
  }
  const artifactRoot = resolveArtifactRoot(
    projectRoot,
    normalized,
    options?.artifactRoot,
    options?.generatedRunner !== undefined
      ? (generatedEnvironment ?? 'production')
      : undefined,
  );
  return defineReleaseDeployConfig({
    project: release.project,
    projectRoot,
    artifactRoot,
    runnerEntrypoint: entrypoint,
    ...(options?.generatedRunner
      ? {
          generatedRunner: {
            ...options.generatedRunner,
            ...(generatedEnvironment !== undefined
              ? { environment: generatedEnvironment }
              : {}),
            ...(declaration.appTree !== undefined
              ? { appTree: declaration.appTree }
              : {}),
          },
        }
      : {}),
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

export function requireRelease(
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
