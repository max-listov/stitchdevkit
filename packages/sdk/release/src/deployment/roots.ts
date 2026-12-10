import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';

/**
 * Which deployment owns which release root on this node.
 *
 * The root was a string in the repository (`project.runtimeRoot`), and
 * `releases/`, `state/` and `current` are all derived from it. Two deployments of one
 * project on one machine therefore shared a release root and a `current`
 * symlink: the second silently overwrote the first one's active release. The
 * catalog forbade one identity from *changing* its root and said nothing about
 * two identities sharing one.
 *
 * By the border rule this program uses — a value you cannot fill in without
 * knowing where the code runs is a binding — the root belongs to the node. The
 * registry is that ownership written down: assignment is idempotent by deployment
 * key, an existing path is adopted rather than moved, and a root already owned
 * by another deployment is refused before anything is built.
 */
export const DeploymentRootRegistrySchema = z.strictObject({
  schema: z.literal('deployment-roots/v1'),
  revision: z.number().int().nonnegative(),
  deployments: z.array(
    z.strictObject({
      identity: ReleaseObservationIdentitySchema,
      runtimeRoot: z
        .string()
        .startsWith('/')
        .transform((root) => path.resolve(root)),
      origin: z.enum(['declared', 'issued']),
      assignedAt: UtcInstantSchema,
    }),
  ),
});
export type DeploymentRootRegistry = z.infer<typeof DeploymentRootRegistrySchema>;

export const DeploymentRootReadSchema = z.strictObject({
  schema: z.literal('deployment-root-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  runtimeRoot: AbsolutePathSchema.nullable(),
});

type DeploymentRootAssignment =
  | { status: 'assigned'; runtimeRoot: string; origin: 'declared' | 'issued' }
  | {
      status: 'root-owned-by-another-deployment';
      runtimeRoot: string;
      owner: ReleaseObservationIdentity;
    };

const EMPTY: DeploymentRootRegistry = {
  schema: 'deployment-roots/v1',
  revision: 0,
  deployments: [],
};

export function deploymentRootRegistryFile(stateRoot: string): string {
  return path.join(stateRoot, 'deployment-roots.json');
}

export async function readDeploymentRootRegistry(
  stateRoot: string,
): Promise<DeploymentRootRegistry> {
  const raw = await readTextOrNull(deploymentRootRegistryFile(stateRoot));
  if (raw === null) return EMPTY;
  const parsed = DeploymentRootRegistrySchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) {
    throw new Error(
      `deployment-root-registry-corrupt: ${deploymentRootRegistryFile(stateRoot)}`,
    );
  }
  return parsed.data;
}

export function rootEntry(
  registry: DeploymentRootRegistry,
  identity: ReleaseObservationIdentity,
) {
  const key = canonicalJson(identity);
  return registry.deployments.find((entry) => canonicalJson(entry.identity) === key);
}

export async function readAssignedDeploymentRoot(
  stateRoot: string,
  identity: ReleaseObservationIdentity,
): Promise<string | null> {
  const registry = await readDeploymentRootRegistry(stateRoot);
  if (!rootEntry(registry, identity)) return null;
  const assignment = inspectDeploymentRoot({ registry, identity });
  if (assignment.status !== 'assigned')
    throw new Error(describeDeploymentRootConflict(assignment));
  return assignment.runtimeRoot;
}

/**
 * The root a deployment gets when nobody declared one.
 *
 * Derived from the deployment key alone, so the same deployment lands in the same place
 * on every node and two deployments of one project can never collide.
 */
/**
 * Where a node puts deployments it was not told about.
 *
 * A default, not a law: the node says where its own runtime lives, and a node
 * that says nothing lands on the conventional place. It was previously the only
 * possible answer, which made every issued root a statement about one machine's
 * layout written into generic code.
 */
export const DEFAULT_ISSUED_DEPLOYMENT_BASE = '/srv';

/** Where, under a deployment's root, the node keeps the registry of the products it published. */
export const PRODUCT_REGISTRY_RELATIVE_SEGMENTS: readonly string[] = [
  'state',
  'runtime',
  'product-release-registry.json',
];

/** The bare repository a deployment's releases are fetched from, under its root. */
export const DEPLOYMENT_REPOSITORY_DIRECTORY = 'repo.git';

export function issuedDeploymentRoot(input: {
  base: string;
  identity: ReleaseObservationIdentity;
}): string {
  return path.join(
    input.base,
    `${input.identity.projectId}-${input.identity.deploymentId}-${input.identity.environment}`,
  );
}

export function inspectDeploymentRoot(input: {
  registry: DeploymentRootRegistry;
  identity: ReleaseObservationIdentity;
  declaredRoot?: string | undefined;
  issuedBase?: string;
}): DeploymentRootAssignment {
  const key = canonicalJson(input.identity);
  const existing = rootEntry(input.registry, input.identity);
  const runtimeRoot = path.resolve(
    existing?.runtimeRoot ??
      input.declaredRoot ??
      issuedDeploymentRoot({
        base: input.issuedBase ?? DEFAULT_ISSUED_DEPLOYMENT_BASE,
        identity: input.identity,
      }),
  );
  const owner = input.registry.deployments.find(
    (entry) => entry.runtimeRoot === runtimeRoot && canonicalJson(entry.identity) !== key,
  );
  return owner
    ? { status: 'root-owned-by-another-deployment', runtimeRoot, owner: owner.identity }
    : {
        status: 'assigned',
        runtimeRoot,
        origin: existing?.origin ?? (input.declaredRoot ? 'declared' : 'issued'),
      };
}

/**
 * Assign, adopt or refuse — and never move bytes.
 *
 * A deployment that already has a root keeps it, so an existing placement is
 * imported exactly where it lives and nothing restarts. A declared root that
 * another deployment already owns is refused by name; without a declaration the node
 * issues one from the deployment key.
 */
export async function assignDeploymentRoot(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  declaredRoot?: string | undefined;
  issuedBase?: string;
  expectedRuntimeRoot?: string;
  now?: () => Date;
}): Promise<DeploymentRootAssignment> {
  /* One writer at a time: an issued root is ownership, not a suggestion. */
  return await withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'deployment-roots' },
    async () => await assignDeploymentRootUnderLock(input),
  );
}

export async function assignDeploymentRootUnderLock(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  declaredRoot?: string | undefined;
  issuedBase?: string;
  expectedRuntimeRoot?: string;
  now?: () => Date;
}): Promise<DeploymentRootAssignment> {
  const registry = await readDeploymentRootRegistry(input.stateRoot);
  const assignment = inspectDeploymentRoot({ ...input, registry });
  if (assignment.status !== 'assigned') return assignment;
  const { runtimeRoot, origin } = assignment;
  if (input.expectedRuntimeRoot && runtimeRoot !== input.expectedRuntimeRoot)
    throw new Error('deployment-install-plan-changed: runtime root changed');
  if (rootEntry(registry, input.identity)) return assignment;
  const next = DeploymentRootRegistrySchema.parse({
    schema: 'deployment-roots/v1',
    revision: registry.revision + 1,
    deployments: [
      ...registry.deployments,
      {
        identity: input.identity,
        runtimeRoot,
        origin,
        assignedAt: (input.now ?? (() => new Date()))().toISOString(),
      },
    ].sort((left, right) =>
      canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
    ),
  });
  await writeDeploymentRootRegistryUnderLock(input.stateRoot, next);
  return assignment;
}

/** One writer, so assignment and release cannot differ about how it lands. */
export async function writeDeploymentRootRegistryUnderLock(
  stateRoot: string,
  registry: DeploymentRootRegistry,
): Promise<void> {
  await mkdirExactMode(stateRoot, { mode: 0o755, recursive: true });
  const target = deploymentRootRegistryFile(stateRoot);
  await writeFileAtomic(target, `${JSON.stringify(registry, null, 2)}\n`, {
    mode: 0o644,
  });
}

/** What an operator has to read when two deployments want one root. */
export function describeDeploymentRootConflict(assignment: {
  runtimeRoot: string;
  owner: ReleaseObservationIdentity;
}): string {
  return `root-owned-by-another-deployment: ${assignment.runtimeRoot} already belongs to ${assignment.owner.projectId}/${assignment.owner.deploymentId}/${assignment.owner.environment}.\n  Two deployments cannot share a release root: releases, state and the current link are all derived from it. Give this deployment its own root, or let the node issue one by omitting the declaration.`;
}

/**
 * Give back the root of a deployment the node has taken back.
 *
 * The port half of an expired preview was already reclaimed; the root was not,
 * so a run that died left a directory the registry still called owned. The next
 * preview with the same key adopted it — bytes from a dead run under a live
 * deployment — and one that never came back left it there forever.
 *
 * Only the ownership record and only an *issued* root. A declared root belongs
 * to whoever declared it: importing a live placement was never meant to move
 * it, and taking it away on a timer would be exactly that in reverse. The bytes
 * themselves are removed by the retirement path, which knows what is running.
 */
export async function releaseIssuedDeploymentRoot(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  now?: () => Date;
}): Promise<{ released: string | null }> {
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-roots',
    },
    async () => {
      const registry = await readDeploymentRootRegistry(input.stateRoot);
      const key = canonicalJson(input.identity);
      const owned = registry.deployments.find(
        (entry) => canonicalJson(entry.identity) === key,
      );
      if (owned?.origin !== 'issued') return { released: null };
      await writeDeploymentRootRegistryUnderLock(
        input.stateRoot,
        DeploymentRootRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          deployments: registry.deployments.filter(
            (entry) => canonicalJson(entry.identity) !== key,
          ),
        }),
      );
      return { released: owned.runtimeRoot };
    },
  );
}
