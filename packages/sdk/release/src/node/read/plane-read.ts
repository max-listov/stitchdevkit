import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import {
  NodeExportInventorySchema,
  readInstalledAppsVersion,
  readNodeExportInventory,
} from '../commands/export-inventory.ts';
import {
  type NodeEngineFreshness,
  NodeEngineFreshnessSchema,
  readNodeEngineFreshness,
} from '../update/engine-freshness.ts';
import { NodeSurfaceSchema, readInstalledNodeSurfaceOutcome } from '../update/surface.ts';
import { readNodePlaneManifest } from './plane-manifest.ts';
import { NodePlaneManifestSchema } from './plane-manifest-schema.ts';

/**
 * Everything discovery needs about this node, read once and shaped once.
 *
 * The same five facts were already assembled inside `node-surface-read-cli`, so
 * a consumer that could not run a command on the node could not learn them at
 * all: which contract the node speaks, which build is installed, whether the
 * engine is current, what the node plane published, and which commands exist.
 * Answering that over the service contract meant either a second assembly —
 * two readers of one truth, drifting the first time either changed — or this:
 * one reader, and the command keeping only the part that is genuinely its own,
 * which is the compatibility verdict against a requirement the caller names.
 *
 * The manifest carries the rest of what discovery asks for — capabilities,
 * revision, engine version, the lifecycle binding and topic, and the log-follow
 * profile — so it travels whole rather than being restated field by field here.
 * A node that has not published one yet answers `null`, which is a fact about
 * the node and not a failure to read it.
 */
export const NodePlaneReadResultSchema = z.strictObject({
  schema: z.literal('node-plane-read/v1'),
  /**
   * How the installed surface was read, and the surface only when there is
   * one. A corrupt surface carries no fields to report, and an unreadable
   * surface reported as a readable one is the shape that turns "I could not
   * tell" into "this node speaks contract 0".
   */
  installed: z.enum(['installed', 'absent', 'corrupt']),
  surface: NodeSurfaceSchema.nullable(),
  /** The installed build, or null when nothing on disk names one. */
  version: z.string().nullable(),
  engineFreshness: NodeEngineFreshnessSchema.nullable(),
  nodePlane: NodePlaneManifestSchema.nullable(),
  exports: NodeExportInventorySchema,
});
export type NodePlaneReadResult = z.infer<typeof NodePlaneReadResultSchema>;

const NodePlaneConditionalReadBaseSchema = z.object({
  schema: z.literal('node-plane-conditional-read/v1'),
  revision: Sha256HexSchema,
  observedAt: UtcInstantSchema,
});

/**
 * The opt-in conditional answer. The ordinary read keeps its exact v1 shape;
 * only a caller that sends `knownRevision` receives this envelope.
 */
export const NodePlaneConditionalReadResultSchema = z.discriminatedUnion('status', [
  NodePlaneConditionalReadBaseSchema.extend({
    status: z.literal('full'),
    plane: NodePlaneReadResultSchema,
  }).strict(),
  NodePlaneConditionalReadBaseSchema.extend({ status: z.literal('unchanged') }).strict(),
]);

/**
 * Hash only the facts discovery acts on.
 *
 * `checkedAt` proves when freshness was observed, but it is not freshness: leaving
 * it in this digest makes two identical reads unequal merely because time passed.
 * Generation makes a restarted owner return one full snapshot, and caller binds a
 * baseline to the authorization identity that received it.
 */
export function nodePlaneRevision(input: {
  generation: string;
  caller: string | null;
  plane: NodePlaneReadResult;
}): string {
  const engineFreshness = input.plane.engineFreshness
    ? (({ checkedAt: _checkedAt, ...semantic }) => semantic)(input.plane.engineFreshness)
    : null;
  return canonicalDigest({
    generation: input.generation,
    caller: input.caller,
    plane: { ...input.plane, engineFreshness },
  });
}

export async function readNodePlane(
  input: {
    stateRoot?: string;
    binRoot?: string;
    libraryRoot?: string;
    freshness?: () => Promise<NodeEngineFreshness>;
  } = {},
): Promise<NodePlaneReadResult> {
  const platform = hostAppsPlatformPaths({});
  const stateRoot = input.stateRoot ?? platform.stateRoot;
  const libraryRoot = input.libraryRoot ?? platform.libraryRoot;
  const installed = await readInstalledNodeSurfaceOutcome(stateRoot);
  /*
   * Each of the three is read for its own reason and each may fail on its own,
   * so none of them is allowed to take the others down with it: a node whose
   * plane manifest is unpublished still has a surface worth reporting, and an
   * engine freshness that cannot be resolved is `null` rather than an error
   * standing in for five facts that were readable.
   */
  const version = await readInstalledAppsVersion(libraryRoot);
  // tolerates: a freshness that cannot be resolved; it is derived and advisory, decides nothing, and is reported as null.
  const engineFreshness = await (
    input.freshness ?? (() => readNodeEngineFreshness({ libraryRoot }))
  )().catch(() => null);
  /*
   * The result schema has one `null` for "not published" and "could not be read". The reason
   * for the second goes to the log, so a `null` that hides a damaged manifest is findable.
   */
  const nodePlane = await readNodePlaneManifest(stateRoot).catch((cause: unknown) => {
    console.error('node-plane-read-unavailable: plane manifest', cause);
    return null;
  });
  const exports = await readNodeExportInventory(input.binRoot ?? platform.binRoot);
  return NodePlaneReadResultSchema.parse({
    schema: 'node-plane-read/v1',
    installed: installed.status,
    surface: installed.status === 'corrupt' ? null : installed.surface,
    version,
    engineFreshness,
    nodePlane,
    exports,
  });
}
