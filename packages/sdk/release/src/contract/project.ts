import { z } from 'zod';
import type { DeploymentReader } from './deployment-readers.ts';
import { refuseNodeFactsInDeclaration } from './node-facts-in-declaration.ts';
import { type ReleaseNodeFacts, ReleaseNodeFactsSchema } from './node-facts-schema.ts';
import { resolveReleaseObservationIdentity } from './observation.ts';
import {
  assertPlacementComplete,
  type PlacementNotApplicable,
  placementAbsences,
} from './placement-applicability.ts';
import {
  type ReleaseProjectSchema,
  RepositoryReleaseProjectSchema,
} from './project-validation.ts';
import { ReleaseRefusal } from './release-refusal.ts';
import { withWireKitProject } from './wire-kit.ts';

/**
 * The project the engine runs: the repository half bound to the facts of the node it runs on.
 * `sshHost` is present only on the release machine, which reaches the node by it.
 */
export type ReleaseProject = z.infer<typeof ReleaseProjectSchema>;
export type ReleaseProjectInput = z.input<typeof ReleaseProjectSchema>;

/** A release project as its repository states it, the same on every node and every machine. */
export type RepositoryReleaseProject = z.infer<typeof RepositoryReleaseProjectSchema>;
export type RepositoryReleaseProjectInput = z.input<
  typeof RepositoryReleaseProjectSchema
>;

/** The project as the release machine holds it: bound, and reachable by the alias of its binding. */
export type ReachableReleaseProject = ReleaseProject & { sshHost: string };

/**
 * A release project, as its repository states it. Where it runs is not part of it: the node a
 * deployment goes to is bound on the release machine (`devkit release bind`) and that node answers
 * its own roots, so a fact of a machine written here is refused as a key the schema does not know.
 */
export function defineReleaseProject(
  project: RepositoryReleaseProjectInput,
): RepositoryReleaseProject {
  refuseNodeFactsInDeclaration(project, 'project');
  const parsed = RepositoryReleaseProjectSchema.parse(project);
  return {
    ...parsed,
    processes: parsed.processes.map((process) =>
      process.wireServices
        ? {
            ...process,
            wireServices: withWireKitProject(process.wireServices, parsed.id),
          }
        : process,
    ),
  };
}

/**
 * The repository half bound to the facts its node answered: the project the engine runs.
 *
 * Whatever the project was handed with, only its repository half is bound: a project bound once
 * already carries a root and a host of its own, and an answer that names no root yet must not leave
 * the previous one standing beside the new repository.
 */
export function bindReleaseProject(
  project: RepositoryReleaseProject,
  facts: ReleaseNodeFacts,
): ReleaseProject {
  const node = ReleaseNodeFactsSchema.parse(facts);
  const { productRelease, ...repository } = repositoryHalf(project);
  return {
    ...repository,
    deploymentReaders: deploymentReadersOn(repository, node),
    repositoryRoot: node.repositoryRoot,
    environmentFile: node.environmentFile,
    ...(node.runtimeRoot === undefined ? {} : { runtimeRoot: node.runtimeRoot }),
    ...(productRelease === undefined
      ? {}
      : {
          productRelease: {
            ...productRelease,
            registryFile: node.productReleaseRegistryFile,
          },
        }),
  };
}

/**
 * The accounts besides the units that read a deployment's releases: the node's web server, for a
 * deployment whose files it serves, and nobody for any other.
 *
 * Which account that is belongs to the node, not to the repository: `www-data` on one distribution
 * is `nginx` on another. A deployment with files to serve on a node whose profile names no web
 * server is refused by name, because its release tree admits only the deployment's own units.
 */
function deploymentReadersOn(
  project: Pick<RepositoryReleaseProject, 'runtimeManifest' | 'webServerTraversal'>,
  node: ReleaseNodeFacts,
): DeploymentReader[] {
  const served = (project.runtimeManifest?.targets ?? []).filter(
    (target) => target.kind === 'static',
  );
  const traversal = project.webServerTraversal;
  if (served.length === 0 && traversal === undefined) return [];
  if (node.webServer === undefined) {
    const subject =
      served.length > 0
        ? `${served.map((target) => target.id).join(', ')} is served by the node's web server from the release tree`
        : `this deployment declares webServerTraversal: '${traversal}' for the node's web server`;
    throw new ReleaseRefusal(
      'deployment-readers-missing',
      `${subject}, which admits only the deployment's owner and its units, and the settings of this node name no web server account. On the node, name the account its web server runs as (devkit settings web-server user www-data --why "the web server" on Debian), then release again`,
    );
  }
  return [node.webServer];
}

/** A bound project on the release machine, with the alias its deployment binding names. */
export function reachableReleaseProject(
  project: ReleaseProject,
  sshHost: string,
): ReachableReleaseProject {
  return { ...project, sshHost: z.string().min(1).parse(sshHost) };
}

/** Either half of a project: what `repositoryHalf` reads. */
type EitherHalf = Omit<
  ReleaseProject,
  'productRelease' | 'repositoryRoot' | 'environmentFile' | 'deploymentReaders'
> &
  Partial<
    Pick<ReleaseProject, 'repositoryRoot' | 'environmentFile' | 'deploymentReaders'>
  > & {
    productRelease?: RepositoryReleaseProject['productRelease'] & {
      registryFile?: string;
    };
  };

/** The repository half of a project, whichever half it was handed. */
export function repositoryHalf(project: EitherHalf): RepositoryReleaseProject {
  const {
    sshHost: _sshHost,
    repositoryRoot: _repositoryRoot,
    runtimeRoot: _runtimeRoot,
    environmentFile: _environmentFile,
    deploymentReaders: _deploymentReaders,
    productRelease,
    ...repository
  } = project;
  if (productRelease === undefined) return repository;
  const { registryFile: _registryFile, ...declared } = productRelease;
  return { ...repository, productRelease: declared };
}

export function getReleaseProcesses(project: ReleaseProject) {
  return project.processes;
}

/** Strip evidence-only metadata before handing project context to decision capabilities. */
export function releaseDecisionProject(project: ReleaseProject): ReleaseProject {
  const { observation: _observation, ...decisionProject } = project;
  return decisionProject;
}

/**
 * The same judgement asked of a release project and the passport of its commit.
 *
 * Only a project with a runtime manifest has a placement: it is what the node registers as a
 * deployment, and a release without one leaves no row whose ports or routes anybody reads. A
 * placed site of this deployment's environment is a port and a route at once — a name that
 * answers on a listener — as the passport's owner reads it.
 */
export function assertReleasePlacementComplete(input: {
  project: RepositoryReleaseProject;
  placements: readonly { environment: string }[];
  notApplicable: PlacementNotApplicable;
}): void {
  const declaration = input.project.runtimeManifest;
  if (!declaration) return;
  const environment = resolveReleaseObservationIdentity(input.project)?.environment;
  const here = input.placements.filter((site) => site.environment === environment);
  assertPlacementComplete({
    declared: {
      /* The node issues a port to every name the release reads one from. */
      ports: (input.project.environmentNames?.ports.length ?? 0) > 0,
      routes: declaration.routes.length > 0 || here.length > 0,
    },
    notApplicable: placementAbsences({
      targets: declaration.targets,
      declared: input.notApplicable,
    }),
  });
}
