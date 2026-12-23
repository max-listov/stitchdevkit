import { homedir } from 'node:os';
import { z } from 'zod';
import packageMetadata from '../../../../package.json' with { type: 'json' };
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import { probeUnixSocket } from '../service/socket-state.ts';
import { readNodeSurfaceHold } from './hold.ts';

/**
 * What an application that installs products reads about this one: `devkit status --brief --json`,
 * one line and exit code 0 in every state. The shape is the family's release contract
 * (`ProductBriefStatusSchema` of `stitchkit/products`), which a test holds this one to.
 */
export const DevkitBriefStatusSchema = z.strictObject({
  tool: z.literal('stitchdevkit'),
  /** The version of the `devkit` that answers. */
  version: z.string().min(1),
  /** The version of the node services; `null` when the node has none. */
  daemonVersion: z.string().nullable(),
  /** Whether this machine is a node that knows where its updates come from. */
  configured: z.boolean(),
  daemonState: z.enum(['running', 'stopped', 'unconfigured']),
  /** The version updates are held at, and why; `null` when nothing holds them. */
  update: z.strictObject({ maxVersion: z.string(), reason: z.string() }).nullable(),
});
export type DevkitBriefStatus = z.infer<typeof DevkitBriefStatusSchema>;

/** The answer of one question, or `fallback` when the machine does not let it be read. */
async function answerOr<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    // tolerates: a state this account cannot read or that is damaged. The brief status answers in
    // every state; `devkit status` is the command that names what is wrong.
    return fallback;
  }
}

/** Whether the resident listens. A socket this account may not open is one somebody serves. */
async function residentAnswers(socketPath: string): Promise<boolean> {
  const found = await probeUnixSocket(socketPath);
  return found.socket === 'listening' || found.socketReason === 'EACCES';
}

export async function readDevkitBriefStatus(
  input: { platform?: NodeJS.Platform; targetRoot?: string; homeDirectory?: string } = {},
): Promise<DevkitBriefStatus> {
  const paths = hostAppsPlatformPaths({
    platform: input.platform ?? process.platform,
    homeDirectory: input.homeDirectory ?? homedir(),
    targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
  });
  const [profile, daemonVersion, hold] = await Promise.all([
    answerOr(() => readHostAppsProfile({ profileFile: paths.profileFile }), null),
    answerOr(() => readInstalledAppsVersion(paths.libraryRoot), null),
    answerOr(() => readNodeSurfaceHold(paths.stateRoot), null),
  ]);
  const daemonState =
    daemonVersion === null
      ? 'unconfigured'
      : (await residentAnswers(paths.residentReadSocket))
        ? 'running'
        : 'stopped';
  const version = packageMetadata.version;
  return DevkitBriefStatusSchema.parse({
    tool: 'stitchdevkit',
    version,
    daemonVersion,
    configured: profile?.surfaceUpdateSource != null,
    daemonState,
    update:
      hold === null
        ? null
        : { maxVersion: hold.version ?? daemonVersion ?? version, reason: hold.reason },
  });
}

/** The brief status for a person. */
export function renderDevkitBriefStatus(status: DevkitBriefStatus): string {
  const held = status.update === null ? '' : `, updates held: ${status.update.reason}`;
  return `DevKit ${status.version}, node services ${status.daemonState}${held}\n`;
}
