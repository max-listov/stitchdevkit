import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { presenceOf } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../../contract/observation.ts';
import { withNodeStateLock } from '../state-lock.ts';
import type { DeploymentRouteCheckpoint } from './schema.ts';
import { type NodeRouteFragment, NodeRouteFragmentSchema } from './schema.ts';

/**
 * What this node put into the shared nginx tree, written down by the node that
 * put it there.
 *
 * The project stopped observing nginx and started writing it, and says why in
 * its own words: a guarantee cannot be given by observation, and deriving a
 * route from what the machine happens to answer is the same mistake as deriving
 * port ownership from a socket scan. But the record of what was written existed
 * only as the return value of the render — so from outside, the node's own
 * routes were exactly as invisible as anybody else's, and the drift check that
 * would catch somebody writing into the shared tree behind the owner's back
 * could not be computed at all.
 *
 * This is the intent half, and only the intent half: domains, listeners,
 * exposure, the upstream the reservation produced, and the certificate status
 * the node computed when it installed. Whether nginx is currently answering
 * that way is the observer's question, and the point of writing this down is
 * that the two can finally be compared.
 */
export const NodeRouteRegistrySchema = z.strictObject({
  schema: z.literal('node-routes/v1'),
  revision: z.number().int().nonnegative(),
  routes: z.array(NodeRouteFragmentSchema),
});
export type NodeRouteRegistry = z.infer<typeof NodeRouteRegistrySchema>;

const EMPTY: NodeRouteRegistry = { schema: 'node-routes/v1', revision: 0, routes: [] };

function nodeRouteRegistryFile(stateRoot: string): string {
  if (!path.isAbsolute(stateRoot)) throw new Error('node state root must be absolute');
  return path.join(stateRoot, 'runtime', 'routes.json');
}

function routeKey(identity: ReleaseObservationIdentity, routeId: string): string {
  return `${identity.projectId}\u0000${identity.deploymentId}\u0000${identity.environment}\u0000${routeId}`;
}

/**
 * A damaged registry is not an empty one.
 *
 * Read as empty, the node would report that it owns no routes — and a reader
 * comparing that against a machine full of server blocks would conclude that
 * every one of them is foreign, which is the opposite of the truth and exactly
 * the alarm this surface exists to make trustworthy.
 */
export async function readNodeRouteRegistry(
  stateRoot: string,
): Promise<NodeRouteRegistry> {
  const target = nodeRouteRegistryFile(stateRoot);
  const read = await presenceOf(() => readFile(target, 'utf8'));
  if (read.status === 'absent') return EMPTY;
  if (read.status === 'unavailable')
    throw new Error(`node-route-registry-unavailable: ${target}`, { cause: read.cause });
  const parsed = NodeRouteRegistrySchema.safeParse(parseJsonOrNull(read.value));
  if (!parsed.success) throw new Error(`node-route-registry-corrupt: ${target}`);
  return parsed.data;
}

async function writeRegistry(stateRoot: string, value: NodeRouteRegistry): Promise<void> {
  const target = nodeRouteRegistryFile(stateRoot);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${canonicalJson(value)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

/** Compare-and-restore this domain only; another deployment's registry entries survive. */
export async function restoreNodeRouteRegistry(
  checkpoint: DeploymentRouteCheckpoint,
): Promise<void> {
  const saved = checkpoint.registry;
  if (!saved) return;
  await withNodeStateLock(
    { stateRoot: saved.stateRoot, name: 'node-route-registry' },
    async () => {
      const current = await readNodeRouteRegistry(saved.stateRoot);
      const belongs = (one: NodeRouteFragment) =>
        canonicalJson(one.identity) === canonicalJson(saved.identity) &&
        one.domains.some((domain) => saved.domains.includes(domain));
      const owned = current.routes.filter(belongs);
      if (canonicalJson(owned) === canonicalJson(saved.previousRoutes)) return;
      if (
        owned.length === 0 ||
        owned.some(
          (one) => one.file !== checkpoint.file || one.sha256 !== saved.installedSha256,
        )
      )
        throw new Error('node-route-registry-restore-conflict');
      const routes = [
        ...current.routes.filter((one) => !belongs(one)),
        ...saved.previousRoutes,
      ].sort((left, right) =>
        routeKey(left.identity, left.routeId).localeCompare(
          routeKey(right.identity, right.routeId),
        ),
      );
      await writeRegistry(saved.stateRoot, {
        ...current,
        revision: current.revision + 1,
        routes,
      });
    },
  );
}

/** One domain composition replaces all earlier roles of that deployment/domain together. */
export async function recordNodeRouteGroup(input: {
  stateRoot: string;
  fragments: NodeRouteFragment[];
}): Promise<NodeRouteRegistry> {
  const first = input.fragments[0];
  if (!first) throw new Error('node-route-group-empty');
  const fragments = input.fragments.map((one) => NodeRouteFragmentSchema.parse(one));
  if (
    fragments.some(
      (one) =>
        canonicalJson(one.identity) !== canonicalJson(first.identity) ||
        canonicalJson(one.domains) !== canonicalJson(first.domains) ||
        one.file !== first.file ||
        one.sha256 !== first.sha256,
    )
  )
    throw new Error('node-route-group-mismatch');
  return withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'node-route-registry' },
    async () => {
      const current = await readNodeRouteRegistry(input.stateRoot);
      const routes = current.routes.filter(
        (one) =>
          !(
            canonicalJson(one.identity) === canonicalJson(first.identity) &&
            one.domains.some((domain) => first.domains.includes(domain))
          ),
      );
      routes.push(...fragments);
      routes.sort((left, right) =>
        routeKey(left.identity, left.routeId).localeCompare(
          routeKey(right.identity, right.routeId),
        ),
      );
      const next = NodeRouteRegistrySchema.parse({
        ...current,
        revision: current.revision + 1,
        routes,
      });
      await writeRegistry(input.stateRoot, next);
      return next;
    },
  );
}

/** Drop every route of one deployment, which is what retiring it means. */
export async function forgetNodeRoutes(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
}): Promise<NodeRouteRegistry> {
  return withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'node-route-registry' },
    async () => {
      const identity = ReleaseObservationIdentitySchema.parse(input.identity);
      const current = await readNodeRouteRegistry(input.stateRoot);
      const routes = current.routes.filter(
        (route) =>
          route.identity.projectId !== identity.projectId ||
          route.identity.deploymentId !== identity.deploymentId ||
          route.identity.environment !== identity.environment,
      );
      if (routes.length === current.routes.length) return current;
      const next = NodeRouteRegistrySchema.parse({
        schema: 'node-routes/v1',
        revision: current.revision + 1,
        routes,
      });
      await writeRegistry(input.stateRoot, next);
      return next;
    },
  );
}
