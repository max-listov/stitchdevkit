import type { ReleaseCommands } from 'stitchdevkit/release/library';
import { z } from 'zod';

/**
 * What this node holds against `devkit update`, read before a release and again by its
 * `node-update` stage.
 *
 * A node that runs a working-tree build is held on purpose: `dev:deliver` pins updates so the
 * build is not replaced under the person trying it. A release used to meet that hold only in
 * `node-update`, after GitHub and npm had published, and then `status` reported the node a
 * version behind — though the hold was on disk from the first second of the run. So the release
 * says it before its first stage, and `node-update` acts on the same reading.
 *
 * A working-tree build of the very version being released is that version's candidate tried
 * early: the signed release supersedes it, so `node-update` restores the signed release over it
 * and goes on. A build of any other version, or a hold an operator set by hand, is somebody's
 * decision about this node; `node-update` stops on it, says how to lift it, and the release
 * stands without the node.
 */
const NodeHoldStatusSchema = z.looseObject({
  hold: z
    .looseObject({
      reason: z.string(),
      heldAt: z.string(),
      version: z.string().nullable(),
    })
    .nullable(),
  devBuild: z
    .looseObject({
      buildHash: z.string(),
      baseVersion: z.string(),
      installedAt: z.string(),
      holdCreatedByDevDelivery: z.boolean(),
    })
    .nullable()
    .optional(),
});
export type NodeHoldStatus = z.infer<typeof NodeHoldStatusSchema>;

export const DEV_RESTORE_COMMAND: readonly [string, ...string[]] = [
  'bun',
  'run',
  'dev:restore',
  '--local',
  '--confirm',
];

export type NodeUpdatePlan =
  | { action: 'update' }
  | { action: 'restore-then-update'; line: string }
  | { action: 'stop'; line: string };

/** What `node-update` will do on this node for `version`, and the line that says so. */
export function nodeUpdatePlan(status: NodeHoldStatus, version: string): NodeUpdatePlan {
  const build = status.devBuild ?? null;
  if (build !== null) {
    const named = `dev build ${build.buildHash.slice(0, 12)} of ${build.baseVersion}, installed ${build.installedAt}`;
    if (build.baseVersion === version && build.holdCreatedByDevDelivery)
      return {
        action: 'restore-then-update',
        line: `node-dev-build-superseded: this node runs ${named}; node-update restores the signed release over it (${DEV_RESTORE_COMMAND.join(' ')}) and then takes ${version}`,
      };
    return {
      action: 'stop',
      line: `node-dev-build-held: this node runs ${named}; node-update will not replace it with ${version}. To have this node take ${version}, run ${DEV_RESTORE_COMMAND.join(' ')} first`,
    };
  }
  if (status.hold !== null)
    return {
      action: 'stop',
      line: `node-updates-held: updates on this node are held since ${status.hold.heldAt}${status.hold.version === null ? '' : ` at ${status.hold.version}`}: ${status.hold.reason}; node-update will not take ${version} until the hold is lifted`,
    };
  return { action: 'update' };
}

/**
 * POSIX shell probe locating the host-installed `devkit` outside any `node_modules` tree.
 *
 * `bun run release` prepends `<checkout>/node_modules/.bin` to `PATH`, where a workspace link
 * resolves to the unreleased tree rather than the host binary currently supervising the node.
 */
export const HOST_DEVKIT_LOOKUP_SCRIPT =
  'set -f; IFS=:; for d in $PATH; do case "/$d/" in */node_modules/*) continue ;; esac; [ -n "$d" ] || continue; case "$d" in */) c="$d"devkit ;; *) c="$d/devkit" ;; esac; if [ -f "$c" ] && [ -x "$c" ]; then printf \'%s\\n\' "$c"; exit 0; fi; done; exit 1';

/** Locate the host-installed `devkit` executable on `PATH`, skipping any `node_modules` entries. */
export async function resolveHostDevkit(
  commands: ReleaseCommands,
): Promise<string | null> {
  const located = await commands.capture(['sh', '-c', HOST_DEVKIT_LOOKUP_SCRIPT]);
  if (located.exitCode !== 0) return null;
  const resolved = located.stdout.trim();
  return resolved === '' ? null : resolved;
}

/**
 * This node's hold, read from the host-installed `devkit status --json`; `null` on a machine
 * without host `devkit`, which has nothing to update. An answer that cannot be read is an error,
 * not "no hold".
 */
export async function readNodeHold(
  commands: ReleaseCommands,
  hostDevkit?: string,
): Promise<NodeHoldStatus | null> {
  const devkit = hostDevkit ?? (await resolveHostDevkit(commands));
  if (devkit === null) return null;
  const answer = await commands.capture([devkit, 'status', '--json']);
  if (answer.exitCode !== 0)
    throw new Error(
      `node-hold-unreadable: devkit status --json exited ${answer.exitCode}: ${answer.stderr || answer.stdout}`,
    );
  return NodeHoldStatusSchema.parse(JSON.parse(answer.stdout));
}
