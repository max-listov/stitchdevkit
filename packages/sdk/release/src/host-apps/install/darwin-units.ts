import path from 'node:path';
import { mkdirExactMode, writeFileExactMode } from '../../../../src/index.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../../../src/node-target-root.ts';
import { CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT } from '../../consumer-update/authority-policy.ts';
import { NODE_OBSERVATION_SOCKET_ENV } from '../../node/observation/policy.ts';
import type { residentInstallTransaction } from '../../node/resident/install-transaction.ts';
import { xml } from '../../node/update/launch-agent.ts';
import { prepareNodeUpdateLaunchAgent } from '../../node/update/scheduler-install.ts';
import {
  RESIDENT_READ_SOCKET_ENV,
  RUNTIME_OWNER_SOCKET_ENV,
} from '../../runtime/owner/owner-policy.ts';
import { activateRuntimeOwnerLaunchAgent } from '../launchd.ts';
import { ensureSignedBundle } from '../macos-bundle/bundle.ts';
import type { HostAppsProfile } from '../profile.ts';
import type {
  HostAppsInstallInput,
  HostAppsPaths,
  PreparedPlatformServices,
  ResidentReadActivation,
} from './contract.ts';

/**
 * The LaunchAgent plist of the resident reader and runtime owner.
 *
 * launchd discards the output of a job that declares no path for it, so a job without
 * `StandardOutPath` and `StandardErrorPath` leaves a node whose reader died with no trace to
 * read. systemd needs no equivalent: it captures a unit's output into the journal unasked. The
 * two channels are separate files because launchd writes them separately; merging them would
 * invent a stream that does not exist. A host-shaped target root is named in the environment
 * because the agent cannot derive it.
 */
export function renderRuntimeOwnerPlist(input: {
  executable: string;
  bundleExecutable?: string | null;
  paths: HostAppsPaths;
  targetRoot: string;
  outLog: string | null;
  errorLog: string | null;
}): string {
  const { paths, targetRoot } = input;
  const launcher =
    input.bundleExecutable === undefined
      ? paths.bundleExecutable
      : input.bundleExecutable;
  const programArguments = launcher ? [launcher, input.executable] : [input.executable];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>com.stitchdevkit.runtime-owner</string>',
    `<key>ProgramArguments</key><array>${programArguments.map((argument) => `<string>${xml(argument)}</string>`).join('')}</array>`,
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><true/>',
    '<key>ThrottleInterval</key><integer>1</integer>',
    ...(input.outLog === null
      ? []
      : [`<key>StandardOutPath</key><string>${xml(input.outLog)}</string>`]),
    ...(input.errorLog === null
      ? []
      : [`<key>StandardErrorPath</key><string>${xml(input.errorLog)}</string>`]),
    '<key>EnvironmentVariables</key><dict>',
    `<key>${RESIDENT_READ_SOCKET_ENV}</key><string>${xml(paths.residentReadSocket)}</string>`,
    `<key>${NODE_OBSERVATION_SOCKET_ENV}</key><string>${xml(paths.nodeObservationSocket)}</string>`,
    `<key>${RUNTIME_OWNER_SOCKET_ENV}</key><string>${xml(paths.runtimeOwnerSocket)}</string>`,
    `<key>${CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT}</key><string>${xml(paths.consumerUpdateAuthoritySocket)}</string>`,
    ...(targetRoot === '/'
      ? []
      : [`<key>${NODE_ROOT_ENVIRONMENT}</key><string>${xml(targetRoot)}</string>`]),
    '</dict>',
    '</dict></plist>',
    '',
  ].join('\n');
}

/**
 * Writes the runtime-owner LaunchAgent and returns its deferred activation.
 */
async function prepareRuntimeOwnerAgent(input: {
  installer: HostAppsInstallInput;
  paths: HostAppsPaths;
  targetRoot: string;
  versionRoot: string;
  version: string;
  uid: number;
  unit: string;
}): Promise<() => Promise<ResidentReadActivation>> {
  const { installer, paths, targetRoot, unit } = input;
  const executable = path.join(input.versionRoot, 'node-read-service');
  const bundleExecutable = paths.bundleExecutable;
  await mkdirExactMode(path.dirname(unit), { mode: 0o755, recursive: true });
  await mkdirExactMode(path.dirname(paths.runtimeOwnerSocket), {
    mode: 0o750,
    recursive: true,
  });
  const logRoot = paths.residentLogRoot;
  if (logRoot) await mkdirExactMode(logRoot, { mode: 0o750, recursive: true });
  await writeFileExactMode(
    unit,
    renderRuntimeOwnerPlist({
      executable,
      bundleExecutable,
      paths,
      targetRoot,
      outLog: logRoot ? path.join(logRoot, 'resident-read.out.log') : null,
      errorLog: logRoot ? path.join(logRoot, 'resident-read.err.log') : null,
    }),
    { mode: 0o644 },
  );
  return async () => {
    if (targetRoot !== '/' && installer.activateLaunchd !== true)
      return {
        status: 'projected',
        manager: 'launchd',
        executable,
        ...(bundleExecutable ? { bundleExecutable } : {}),
        generation: input.version,
        pid: null,
      };
    return activateRuntimeOwnerLaunchAgent({
      plist: unit,
      executable,
      ...(bundleExecutable ? { bundleExecutable } : {}),
      generation: input.version,
      uid: input.uid,
      ...(installer.launchd ? { controller: installer.launchd } : {}),
    });
  };
}

/**
 * The macOS node's agents: the update scheduler, and the resident reader only for a profile
 * that declares a runtime owner service or a consumer update issuer.
 *
 * The scheduler belongs to the node platform, independently of its workload manager. A node
 * with no resident agent reports `not-applicable` rather than a projection of nothing.
 */
export async function prepareDarwinServices(input: {
  installer: HostAppsInstallInput;
  paths: HostAppsPaths;
  profile: HostAppsProfile;
  targetRoot: string;
  versionRoot: string;
  version: string;
  uid: number;
  transaction: ReturnType<typeof residentInstallTransaction>;
}): Promise<PreparedPlatformServices> {
  const { installer, paths, targetRoot } = input;
  const activatesNative = targetRoot === '/' || installer.activateLaunchd === true;
  if (activatesNative || installer.ensureBundle !== undefined) {
    const rootedHome = path.resolve(paths.binRoot, '../..');
    await (installer.ensureBundle ?? ensureSignedBundle)({
      homeDirectory: rootedHome,
      platform: 'darwin',
      ...(installer.signingIdentity !== undefined
        ? { signingIdentity: installer.signingIdentity }
        : {}),
      ...(installer.forceBundle ? { force: true } : {}),
    });
  }
  const scheduler = await prepareNodeUpdateLaunchAgent({
    paths,
    uid: input.uid,
    onRollback: input.transaction.onRollback,
    afterRestore: input.transaction.afterRestore,
    activate: activatesNative,
    ...(installer.launchd ? { controller: installer.launchd } : {}),
  });
  const unit = paths.readServiceUnit;
  const declaresResident =
    (input.profile.runtimeOwnerService || input.profile.consumerUpdateIssuer) && unit;
  const activateResident = declaresResident
    ? await prepareRuntimeOwnerAgent({ ...input, unit: declaresResident })
    : async (): Promise<ResidentReadActivation> => ({
        status: 'not-applicable',
        manager: null,
        executable: null,
        generation: null,
        pid: null,
      });
  const prepared = {
    bootUnit: null,
    updateTimer: null,
    readServiceUnit: declaresResident || null,
  };
  return {
    ...prepared,
    activate: async () => ({
      ...prepared,
      updateScheduler: await scheduler.activate(),
      residentReadActivation: await activateResident(),
    }),
  };
}
