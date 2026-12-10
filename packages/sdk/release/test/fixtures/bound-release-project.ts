import path from 'node:path';
import type { ReleaseDeployConfig } from '../../src/contract/deploy-config.ts';
import type { DeploymentReader } from '../../src/contract/deployment-readers.ts';
import {
  bindReleaseProject,
  defineReleaseProject,
  type ReachableReleaseProject,
  type ReleaseProjectInput,
  type RepositoryReleaseProject,
  reachableReleaseProject,
} from '../../src/contract/project.ts';
import {
  DEPLOYMENT_REPOSITORY_DIRECTORY,
  PRODUCT_REGISTRY_RELATIVE_SEGMENTS,
} from '../../src/deployment/roots.ts';
import {
  type BoundManagedApplicationRelease,
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../../src/managed-application/managed-application-release.ts';
import {
  type DefineStaticSiteReleaseInput,
  defineStaticSiteRelease,
  type StaticSiteRelease,
} from '../../src/static-site/static-site-release.ts';

/*
 * The project the engine runs, written as one literal, for the tests of the engine and its
 * transports. It is the repository half (`defineReleaseProject`) bound to the facts a node answers
 * (`bindReleaseProject`), exactly what `devkit-release` builds; a consumer never writes one, and
 * no define function takes the facts: they reach the project only through `bindReleaseProject`.
 */

function registryOf(root: string): string {
  return path.join(root, ...PRODUCT_REGISTRY_RELATIVE_SEGMENTS);
}

/** The node a test project reaches when its literal names none, as every project once had to. */
const DEFAULT_TEST_NODE = 'node.example.com';

/** The web server of a test node, as a Debian node's profile names it. */
const DEFAULT_WEB_SERVER: DeploymentReader = { user: 'www-data' };

/** A test node's web server: the default, the one a test names, or none (`null`). */
function webServerOf(node: { webServer?: DeploymentReader | null }) {
  const webServer = node.webServer === undefined ? DEFAULT_WEB_SERVER : node.webServer;
  return webServer === null ? {} : { webServer };
}

/**
 * A bound project from one literal. A literal never states `deploymentReaders`: the node gives its
 * web server to a deployment whose files it serves, and `node.webServer` is that node's answer. A
 * bound project spread into the literal brings the readers it was given, and they are bound anew.
 */
export function boundReleaseProject(
  input: Omit<ReleaseProjectInput, 'deploymentReaders'>,
  node: { webServer?: DeploymentReader | null } = {},
): ReachableReleaseProject {
  const {
    sshHost,
    repositoryRoot,
    runtimeRoot,
    environmentFile,
    productRelease,
    deploymentReaders: _bound,
    ...repository
  } = { deploymentReaders: undefined, ...input };
  const project = defineReleaseProject({
    ...repository,
    ...(productRelease
      ? { productRelease: { unit: productRelease.unit, target: productRelease.target } }
      : {}),
  });
  const bound = bindReleaseProject(project, {
    repositoryRoot,
    environmentFile,
    ...(runtimeRoot === undefined ? {} : { runtimeRoot }),
    productReleaseRegistryFile:
      productRelease?.registryFile ??
      registryOf(runtimeRoot ?? path.dirname(repositoryRoot)),
    ...webServerOf(node),
  });
  return reachableReleaseProject(bound, sshHost ?? DEFAULT_TEST_NODE);
}

type DeclaredProductRelease = NonNullable<
  DefineManagedApplicationReleaseInput['project']['productRelease']
>;

/** The node's facts as a test writes them beside a declaration. */
export interface ManagedNodeFacts {
  sshHost?: string;
  runtimeRoot?: string;
  environmentFile?: string;
  repositoryRoot?: string;
  registryFile?: string;
  /** The node's web server; a Debian node's when absent, none when `null`. */
  webServer?: DeploymentReader | null;
}

/**
 * A managed application's release with the facts of its node written into the same literal, the
 * way the engine tests were written before the two halves were separated: `runtime.runtimeRoot`,
 * `runtime.environmentFile`, `project.sshHost`, `project.repositoryRoot` and
 * `project.productRelease.registryFile` are taken out before the declaration is defined.
 */
export type BoundManagedApplicationReleaseInput = Omit<
  DefineManagedApplicationReleaseInput,
  'application' | 'project'
> & {
  application: Omit<DefineManagedApplicationReleaseInput['application'], 'runtime'> & {
    runtime: DefineManagedApplicationReleaseInput['application']['runtime'] & {
      runtimeRoot?: string;
      environmentFile?: string;
    };
  };
  project: Omit<DefineManagedApplicationReleaseInput['project'], 'productRelease'> & {
    sshHost?: string;
    repositoryRoot?: string;
    /* A bound project spread into the literal brings these two along. */
    runtimeRoot?: string;
    environmentFile?: string;
    productRelease?: DeclaredProductRelease & { registryFile?: string };
  };
};

/** A repository half bound to the node facts a test names, the rest derived as a node derives them. */
export function bindTestNodeFacts(
  project: RepositoryReleaseProject,
  node: ManagedNodeFacts = {},
): ReachableReleaseProject {
  const root =
    node.runtimeRoot ??
    (node.repositoryRoot ? path.dirname(node.repositoryRoot) : `/srv/${project.id}`);
  return reachableReleaseProject(
    bindReleaseProject(project, {
      repositoryRoot:
        node.repositoryRoot ?? path.join(root, DEPLOYMENT_REPOSITORY_DIRECTORY),
      environmentFile: node.environmentFile ?? `/etc/${project.id}.env`,
      ...(node.runtimeRoot === undefined ? {} : { runtimeRoot: node.runtimeRoot }),
      productReleaseRegistryFile: node.registryFile ?? registryOf(root),
      ...webServerOf(node),
    }),
    node.sshHost ?? DEFAULT_TEST_NODE,
  );
}

/** A repository deploy configuration, as `releaseDeployConfigOf` returns it, bound to a test node. */
export function boundDeployConfig(
  config: ReleaseDeployConfig<RepositoryReleaseProject>,
  node: ManagedNodeFacts = {},
): ReleaseDeployConfig<ReachableReleaseProject> {
  return { ...config, project: bindTestNodeFacts(config.project, node) };
}

/** A site's release with its node's facts in `project`, the way the site tests write it. */
export function boundStaticSiteRelease(
  input: Omit<DefineStaticSiteReleaseInput, 'project'> & {
    project: DefineStaticSiteReleaseInput['project'] & {
      sshHost?: string;
      runtimeRoot?: string;
      environmentFile?: string;
      repositoryRoot?: string;
    };
  },
  node: ManagedNodeFacts = {},
): Omit<StaticSiteRelease, 'project'> & { project: ReachableReleaseProject } {
  const {
    sshHost,
    runtimeRoot,
    environmentFile,
    repositoryRoot,
    deploymentReaders: _bound,
    ...project
  } = { deploymentReaders: undefined, ...input.project };
  const release = defineStaticSiteRelease({ ...input, project });
  return {
    ...release,
    project: bindTestNodeFacts(release.project, {
      ...(sshHost === undefined ? {} : { sshHost }),
      ...(runtimeRoot === undefined ? {} : { runtimeRoot }),
      ...(environmentFile === undefined ? {} : { environmentFile }),
      ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
      ...node,
    }),
  };
}

/** `defineManagedApplicationRelease` and the node's facts, bound: what a deploy runs. */
export function boundManagedApplicationRelease(
  input: BoundManagedApplicationReleaseInput,
  node: ManagedNodeFacts = {},
): BoundManagedApplicationRelease & { project: ReachableReleaseProject } {
  const {
    runtimeRoot: declaredRuntimeRoot,
    environmentFile: declaredEnvironmentFile,
    ...runtime
  } = input.application.runtime;
  const {
    sshHost: declaredSshHost,
    repositoryRoot: declaredRepositoryRoot,
    runtimeRoot: projectRuntimeRoot,
    environmentFile: projectEnvironmentFile,
    deploymentReaders: _bound,
    productRelease,
    ...project
  } = { deploymentReaders: undefined, ...input.project };
  let declaredRegistryFile: string | undefined;
  let declaredRelease: DeclaredProductRelease | undefined;
  if (productRelease) {
    const { registryFile, ...rest } = productRelease;
    declaredRegistryFile = registryFile;
    declaredRelease = rest;
  }
  const release = defineManagedApplicationRelease({
    ...input,
    application: { ...input.application, runtime },
    project: {
      ...project,
      ...(declaredRelease ? { productRelease: declaredRelease } : {}),
    },
  });
  const runtimeRoot = node.runtimeRoot ?? declaredRuntimeRoot ?? projectRuntimeRoot;
  const repositoryRoot = node.repositoryRoot ?? declaredRepositoryRoot;
  const root =
    runtimeRoot ??
    (repositoryRoot ? path.dirname(repositoryRoot) : `/srv/${release.project.id}`);
  const bound: BoundManagedApplicationRelease = {
    ...release,
    project: bindReleaseProject(release.project, {
      repositoryRoot: repositoryRoot ?? path.join(root, DEPLOYMENT_REPOSITORY_DIRECTORY),
      environmentFile:
        node.environmentFile ??
        declaredEnvironmentFile ??
        projectEnvironmentFile ??
        `/etc/${release.project.id}.env`,
      ...(runtimeRoot === undefined ? {} : { runtimeRoot }),
      productReleaseRegistryFile:
        node.registryFile ?? declaredRegistryFile ?? registryOf(root),
      ...webServerOf(node),
    }),
  };
  return {
    ...bound,
    project: reachableReleaseProject(
      bound.project,
      node.sshHost ?? declaredSshHost ?? DEFAULT_TEST_NODE,
    ),
  };
}
