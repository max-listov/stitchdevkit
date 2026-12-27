import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { readTextOrNull } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';

/**
 * What a node promises to the projects it runs.
 *
 * Vendoring pins the engine version to the project's own commit. Taking that
 * away — which is the point of installing the engine on the node — means the
 * node starts owning the behaviour of every project on it. That is not a
 * breaking change, it is a silent one, and it is the only cut in this program
 * that is irreversible in the bad direction. So the promise has to exist before
 * the cut, not after.
 *
 * The promise is deliberately about behaviour, not signatures. A node that
 * changed its supervision policy or the semantics of how it hands out ports
 * inside one surface version would change production without touching a single
 * repository.
 */
export const NODE_SURFACE_BEHAVIOUR: readonly string[] = [
  'injected release environment: DEVKIT_RELEASE_SHA, DEVKIT_RELEASE_ROOT, DEVKIT_RELEASE_STATE_ROOT, DEVKIT_RELEASE_IDENTITY_FILE and declared stateRootEnv names',
  'supervision model and its failures: restart policy, cgroup bounds, what counts as a terminal outcome',
  'boot readiness contract: the probe kinds a node accepts and what each one proves',
  'declaration shape: which project fields are required and which are derived',
  'activation and rollback guarantees: atomicity, what is restored, what is left alone',
  'what the node can be asked about itself: which surfaces answer, and what each answer contains',
];

export const NodeSurfaceSchema = z
  .strictObject({
    schema: z.literal('node-surface/v1'),
    /** Incompatible behaviour changes move this. */
    major: z.number().int().nonnegative(),
    /** Additive behaviour moves this; a project asking for less still runs. */
    minor: z.number().int().nonnegative(),
    /** The oldest major this node still accepts. */
    minimumMajor: z.number().int().nonnegative(),
  })
  .refine((value) => value.minimumMajor <= value.major, {
    error: 'node surface minimumMajor cannot exceed major',
  });
export type NodeSurface = z.infer<typeof NodeSurfaceSchema>;

/** What a project says it was written against. */
export const ProjectSurfaceRequirementSchema = z.strictObject({
  major: z.number().int().nonnegative(),
  minor: z.number().int().nonnegative(),
});
export type ProjectSurfaceRequirement = z.infer<typeof ProjectSurfaceRequirementSchema>;

/**
 * The surface this build of the engine offers.
 *
 * Minor 1 adds the export inventory to the surface answer. It is exactly what
 * `minor` is for — additive behaviour, a project asking for less still runs —
 * and shipping the inventory without moving it was the same defect the
 * inventory itself was written to fix: an older node answers the same schema
 * name with the same status and no inventory in it, so a consumer that asked
 * and got an answer could not tell "this node is older than the field" from
 * "this node has nothing to report". A reader now asks `minor >= 1` instead of
 * inferring from a missing key.
 *
 * The other half of that answer is that the inventory is never empty: it lists
 * every command the engine declares, each with a status, so a node with nothing
 * installed reports every entry as `missing` rather than reporting nothing. A
 * reader should not have to read this source to know it, which is why the
 * contract says so where the field is declared.
 *
 * Minor 2 adds the update field: what this node's own authority currently
 * offers, and whether the installed build is behind it. Same reasoning as minor
 * 1 — a reader asks `minor >= 2` rather than guessing from a key that is not
 * there — and the same reason for existing: until a node said it, being behind
 * was discoverable only by comparing `ls` output across machines by hand.
 *
 * Minor 4 adds the `node-epoch` command, the node half of epochs. A repository
 * that opens or audits an epoch asks `minor >= 4`: on an older node the command
 * is absent and ssh answers `command not found`, which says nothing about why.
 *
 * Minor 5 adds explicit route writer evidence and unknown routing observations.
 * Node generation requires a deployment/domain grant; project-owned routes remain valid.
 * Minor 6 preserves each catalog route's effective pathPrefix in node-routes-read.
 * Readers requiring that fact ask for minor >= 6 rather than defaulting an old answer.
 */
export const CURRENT_NODE_SURFACE: NodeSurface = NodeSurfaceSchema.parse({
  schema: 'node-surface/v1',
  major: 1,
  minor: 6,
  minimumMajor: 1,
});

/**
 * Where the engine came from, which decides whether silence is safe.
 *
 * `vendored-engine` is today: the project carries its own engine, so an
 * undeclared surface is pinned by construction. `node-owned-engine` is what
 * removing vendoring turns on, and there silence is refused.
 */
export type NodeSurfaceEnforcement = 'vendored-engine' | 'node-owned-engine';

export type NodeSurfaceRefusalReason =
  'project-newer' | 'project-older-than-supported' | 'not-declared';

export type NodeSurfaceVerdict =
  | { status: 'compatible'; node: NodeSurface; project: ProjectSurfaceRequirement }
  | {
      status: 'surface-incompatible';
      reason: NodeSurfaceRefusalReason;
      detail: string;
      node: NodeSurface;
      project: ProjectSurfaceRequirement | null;
    };

/**
 * One function answers for both callers.
 *
 * The read-only check offered before a release and the fail-closed check at
 * activation must never disagree, so there is exactly one place that decides.
 * Its refusal is shaped after the consumer updater's `downgrade-refused`: a
 * typed verdict naming both sides, returned before any mutation.
 */
export function classifyNodeSurface(input: {
  node?: NodeSurface;
  project: ProjectSurfaceRequirement | null | undefined;
  enforcement?: NodeSurfaceEnforcement;
}): NodeSurfaceVerdict {
  const node = input.node ?? CURRENT_NODE_SURFACE;
  const project = input.project ?? null;
  const enforcement = input.enforcement ?? 'vendored-engine';
  if (!project) {
    /*
     * While the engine is vendored, the project's engine version is pinned to
     * the project's own commit, so an undeclared surface cannot surprise it.
     * The moment the node owns the engine that stops being true, and silence
     * becomes the exact failure this contract exists to prevent.
     */
    if (enforcement === 'vendored-engine') {
      return { status: 'compatible', node, project: { ...node } };
    }
    return {
      status: 'surface-incompatible',
      reason: 'not-declared',
      detail:
        'the project declares no node surface; unknown compatibility is a refusal, never an assumption',
      node,
      project: null,
    };
  }
  if (project.major < node.minimumMajor) {
    return {
      status: 'surface-incompatible',
      reason: 'project-older-than-supported',
      detail: `project targets surface ${project.major}.${project.minor}; this node supports ${node.minimumMajor}.0 and newer`,
      node,
      project,
    };
  }
  if (
    project.major > node.major ||
    (project.major === node.major && project.minor > node.minor)
  ) {
    return {
      status: 'surface-incompatible',
      reason: 'project-newer',
      detail: `project targets surface ${project.major}.${project.minor}; this node offers ${node.major}.${node.minor}`,
      node,
      project,
    };
  }
  return { status: 'compatible', node, project };
}

/** What an operator has to read to know what to do next. */
export function describeNodeSurfaceRefusal(verdict: {
  reason: NodeSurfaceRefusalReason;
  detail: string;
}): string {
  const remediation =
    verdict.reason === 'not-declared'
      ? 'Declare nodeSurface in the project so both sides can be compared.'
      : verdict.reason === 'project-newer'
        ? 'Upgrade the node surface, or release this project from a node that offers it.'
        : 'The project predates the oldest surface this node accepts; migrate it before releasing here.';
  return `surface-incompatible: ${verdict.detail}\n  ${remediation}`;
}

export function nodeSurfaceFile(stateRoot: string): string {
  return path.join(stateRoot, 'node-surface.json');
}

/** Written by the installer beside the identity, so the promise is on disk. */
export async function publishNodeSurface(stateRoot: string): Promise<NodeSurface> {
  await mkdirExactMode(stateRoot, { mode: 0o755, recursive: true });
  const target = nodeSurfaceFile(stateRoot);
  await writeFileAtomic(target, `${JSON.stringify(CURRENT_NODE_SURFACE, null, 2)}\n`, {
    mode: 0o644,
  });
  return CURRENT_NODE_SURFACE;
}

/**
 * The installed surface, or the one this build offers when a node predates the
 * file. Absence is not a refusal: a node that never wrote a surface is running
 * exactly this engine's, because the file is written by the same install.
 */
export type InstalledNodeSurface =
  | { status: 'installed'; surface: NodeSurface }
  | { status: 'absent'; surface: NodeSurface }
  | { status: 'corrupt' };

/**
 * The installed surface, read honestly.
 *
 * Absence is not a refusal and stays that way: a node that never wrote a surface
 * is running exactly this engine's, because the file is written by the same
 * install. Corruption is different in kind. It used to read as the current
 * surface too, which turned *unknown compatibility* into permission — and the
 * contract exists to refuse, so the one path where it cannot refuse is the one
 * that voids it.
 */
export async function readInstalledNodeSurfaceOutcome(
  stateRoot: string,
): Promise<InstalledNodeSurface> {
  const raw = await readTextOrNull(nodeSurfaceFile(stateRoot));
  if (raw === null) return { status: 'absent', surface: CURRENT_NODE_SURFACE };
  const parsed = NodeSurfaceSchema.safeParse(parseJsonOrNull(raw));
  return parsed.success
    ? { status: 'installed', surface: parsed.data }
    : { status: 'corrupt' };
}

/** The surface itself, for callers that have already handled corruption. */
export async function readInstalledNodeSurface(stateRoot: string): Promise<NodeSurface> {
  const outcome = await readInstalledNodeSurfaceOutcome(stateRoot);
  if (outcome.status === 'corrupt') {
    throw new Error(
      'surface-unreadable: the installed node surface is corrupt, and an unreadable surface is not permission to proceed',
    );
  }
  return outcome.surface;
}
