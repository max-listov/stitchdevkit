import { homedir } from 'node:os';
import { z } from 'zod';
import packageMetadata from '../../../../package.json' with { type: 'json' };
import { isMissing } from '../../../../src/fs-presence.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import type { AppIconBuild } from '../../../../src/package-app-icon.ts';
import { APP_ICON_BUILD } from '../../host-apps/macos-bundle/app-icon-bytes.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import { probeUnixSocket } from '../service/socket-state.ts';
import { isDevGenerationActive, readNodeDevBuild } from './dev-build.ts';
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
  /** What the installed files were built from (`development` for a working tree, whatever the version says). */
  build: z.strictObject({ kind: z.enum(['release', 'development']) }),
  /** Why something here is not known, in one plain sentence without paths or raw errors. */
  problem: z.string().min(1).optional(),
});
export type DevkitBriefStatus = z.infer<typeof DevkitBriefStatusSchema>;

type ReadOutcome<T> = { ok: true; value: T } | { ok: false };

/** The answer of one question, or `{ ok: false }` when the machine does not let it be read. */
async function readOrFail<T>(read: () => Promise<T>): Promise<ReadOutcome<T>> {
  try {
    return { ok: true, value: await read() };
  } catch {
    // tolerates: a state this account cannot read or that is damaged. The brief status answers in
    // every state with one plain sentence and no path or raw error text; `devkit status` names details.
    return { ok: false };
  }
}

/** A home folder when the environment has one, without throwing in an empty environment. */
function safeHomeDirectory(homeDirectory?: string): string {
  if (homeDirectory !== undefined && homeDirectory.length > 0) return homeDirectory;
  try {
    const home = homedir();
    if (home.length > 0) return home;
  } catch {
    // tolerates: an environment with no HOME or passwd entry; brief status still exits 0.
  }
  return '/';
}

/** Whether the resident listens. A socket this account may not open is one somebody serves. */
async function residentAnswers(socketPath: string): Promise<boolean> {
  const found = await probeUnixSocket(socketPath);
  return found.socket === 'listening' || found.socketReason === 'EACCES';
}

export async function readDevkitBriefStatus(
  input: {
    platform?: NodeJS.Platform;
    targetRoot?: string;
    homeDirectory?: string;
    /** The package build marker; defaults to the build this package carries. */
    packageBuild?: AppIconBuild;
  } = {},
): Promise<DevkitBriefStatus> {
  const paths = hostAppsPlatformPaths({
    platform: input.platform ?? process.platform,
    homeDirectory: safeHomeDirectory(input.homeDirectory),
    targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
  });
  const [profile, installedVersion, devGeneration, hold, devBuild] = await Promise.all([
    readOrFail(async () => {
      try {
        return await readHostAppsProfile({ profileFile: paths.profileFile });
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    }),
    readOrFail(() => readInstalledAppsVersion(paths.libraryRoot)),
    readOrFail(() => isDevGenerationActive(paths.libraryRoot)),
    readOrFail(() => readNodeSurfaceHold(paths.stateRoot)),
    readOrFail(() => readNodeDevBuild(paths.stateRoot)),
  ]);
  const daemonVersion = installedVersion.ok ? installedVersion.value : null;
  const daemonState =
    daemonVersion === null
      ? 'unconfigured'
      : (await residentAnswers(paths.residentReadSocket))
        ? 'running'
        : 'stopped';
  const version = packageMetadata.version;
  const packageBuild = input.packageBuild ?? APP_ICON_BUILD;
  const isDevelopment =
    packageBuild !== 'release' ||
    version.includes('-dev.') ||
    (devGeneration.ok && devGeneration.value) ||
    (devBuild.ok && devBuild.value !== null);
  const problem = [
    { known: profile.ok, sentence: 'The node profile cannot be read' },
    {
      known: installedVersion.ok && devGeneration.ok,
      sentence: 'The installed node services cannot be read',
    },
    { known: hold.ok, sentence: 'The update hold cannot be read' },
    { known: devBuild.ok, sentence: 'The development build record cannot be read' },
  ].find(({ known }) => !known)?.sentence;
  const holdValue = hold.ok ? hold.value : null;
  return DevkitBriefStatusSchema.parse({
    tool: 'stitchdevkit',
    version,
    daemonVersion,
    configured: profile.ok && profile.value?.surfaceUpdateSource != null,
    daemonState,
    update:
      holdValue === null
        ? null
        : {
            maxVersion: holdValue.version ?? daemonVersion ?? version,
            reason: holdValue.reason,
          },
    build: { kind: isDevelopment ? 'development' : 'release' },
    ...(problem === undefined ? {} : { problem }),
  });
}

/** The brief status for a person. */
export function renderDevkitBriefStatus(status: DevkitBriefStatus): string {
  const kind = status.build.kind === 'development' ? ' (development)' : '';
  const held = status.update === null ? '' : `, updates held: ${status.update.reason}`;
  const problem = status.problem === undefined ? '' : `; ${status.problem}`;
  return `DevKit ${status.version}${kind}, node services ${status.daemonState}${held}${problem}\n`;
}
