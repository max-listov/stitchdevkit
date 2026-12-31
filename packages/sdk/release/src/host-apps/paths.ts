import { homedir } from 'node:os';
import path from 'node:path';
import { accountFolders, machineFolders } from '../../../src/devkit-folders.ts';
import { nodeTargetRoot, underNodeRoot } from '../../../src/node-target-root.ts';
import { CONSUMER_UPDATE_AUTHORITY_SOCKET } from '../consumer-update/authority-policy.ts';
import { nodeCommandPaths } from '../node/commands/commands.ts';
import { NODE_OBSERVATION_SOCKET } from '../node/observation/policy.ts';
import { RESIDENT_RUN_ROOT } from '../node/resident/socket-paths.ts';
import { NODE_PROFILE_FILE } from '../node/settings/places.ts';
import { NODE_UPDATE_LAUNCHD_LABEL } from '../node/update/scheduler-policy.ts';
import { RUNTIME_OWNER_SOCKET } from '../runtime/owner/owner-policy.ts';
import { devkitBundlePaths, previousDevkitBundlePaths } from './macos-bundle/paths.ts';

/*
 * Where a node keeps its files, and nothing else.
 *
 * Its own module because a command that only needs a path should not load the
 * profile schema to get one: the profile module reaches every contract a node
 * declares, and a command answering an empty read paid for all of them at start.
 */

const LINUX_RESIDENT_READ_SOCKET = `${RESIDENT_RUN_ROOT}/node-read.sock`;

/**
 * The root a node is staged under, when it is not the machine root.
 *
 * The installer has always accepted a target root — that is how a node is
 * staged, and how anything can be proven about an installation without an
 * installation. The commands could not: they resolved the machine root and
 * nothing else, so a staged node had binaries that read a different node's
 * state. The environment is the only channel a compiled command invoked by name
 * has, and on a node that environment is root-owned, which is the same trust
 * boundary as the profile it points at.
 */

/** A scoped node context cannot publish into the ambient machine's journal. */
export function nodeObservationStateRootForContext(input: {
  stateRoot: string;
  profileFile: string;
  targetRoot?: string;
}): string {
  const installed = hostAppsPlatformPaths(
    input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot },
  );
  if (
    path.resolve(input.stateRoot) === installed.stateRoot &&
    path.resolve(input.profileFile) === installed.profileFile
  )
    return installed.observationStateRoot;
  return path.join(path.resolve(input.stateRoot), 'node-release-observation');
}

/** The root a node lives under: the one named, else the staged one the environment names, else `/`. */

export type HostAppsPlatformPaths = ReturnType<typeof hostAppsPlatformPaths>;

export function hostAppsPlatformPaths(input: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  targetRoot?: string;
}) {
  const platform = input.platform ?? process.platform;
  const targetRoot = nodeTargetRoot(input);
  if (platform === 'darwin') {
    const homeDirectory = path.resolve(input.homeDirectory ?? homedir());
    const rootedHome = underNodeRoot(targetRoot, homeDirectory);
    const applicationRoot = path.join(
      rootedHome,
      'Library/Application Support/StitchDevKit/apps',
    );
    const bundle = devkitBundlePaths(rootedHome);
    return {
      platform,
      profileFile: path.join(accountFolders(rootedHome).config, NODE_PROFILE_FILE),
      stateRoot: path.join(applicationRoot, 'state'),
      observationStateRoot: path.join(applicationRoot, 'node-release-observation'),
      libraryRoot: path.join(applicationRoot, 'bin'),
      executable: path.join(rootedHome, '.local/bin/apps'),
      /* One expression for where commands live, so the inventory and the
       * installer cannot disagree about which directory it read. */
      binRoot: path.join(rootedHome, '.local/bin'),
      nodeReleaseExecutables: nodeCommandPaths(path.join(rootedHome, '.local/bin')),
      bootUnit: null,
      updateUnit: path.join(
        rootedHome,
        `Library/LaunchAgents/${NODE_UPDATE_LAUNCHD_LABEL}.plist`,
      ),
      updateTimer: null,
      readServiceUnit: path.join(
        rootedHome,
        'Library/LaunchAgents/com.stitchdevkit.runtime-owner.plist',
      ),
      bundlePath: bundle.bundlePath,
      bundleExecutable: bundle.executablePath,
      previousBundleExecutable: previousDevkitBundlePaths(rootedHome).executablePath,
      residentReadSocket: path.join(applicationRoot, 'run/resident-read.sock'),
      nodeObservationSocket: path.join(applicationRoot, 'run/node-observation.sock'),
      runtimeOwnerSocket: path.join(applicationRoot, 'run/runtime-owner.sock'),
      consumerUpdateAuthoritySocket: path.join(
        applicationRoot,
        'run/consumer-update.sock',
      ),
      serviceRoot: path.join(applicationRoot, 'services'),
      publicationRoot: path.join(applicationRoot, 'publications'),
      /*
       * Where the resident's own output goes on this platform.
       *
       * systemd captures a unit's stdout into the journal without being asked;
       * launchd does not — a job that declares no `StandardOutPath` has its output
       * DISCARDED. So the LaunchAgent this installer writes had nowhere to write,
       * and a resident that died complaining left no trace on macOS at all. Read out
       * of somebody's plist by the operator of that machine, not from a report.
       */
      residentLogRoot: path.join(applicationRoot, 'logs'),
      /*
       * The update agent runs this file and nothing else. launchd records a job against the program it
       * was registered with, and an update replaces `devkit`; a record that named the replaced binary
       * made the next slot "spawn failed" and the node stopped updating without a word. The launcher
       * is written once from the install location and never carries a version, so it stays the same
       * file through every update and calls whichever `devkit` is current.
       */
      updateLauncher: path.join(applicationRoot, 'launchers/node-update'),
      updateLog: path.join(applicationRoot, 'logs/node-update.log'),
    };
  }
  const machine = machineFolders(targetRoot);
  return {
    platform,
    profileFile: path.join(machine.config, NODE_PROFILE_FILE),
    stateRoot: path.join(machine.data, 'apps'),
    observationStateRoot: path.join(machine.data, 'node-release-observation'),
    libraryRoot: path.join(targetRoot, 'usr/local/lib/stitchdevkit/apps'),
    executable: path.join(targetRoot, 'usr/local/bin/apps'),
    binRoot: path.join(targetRoot, 'usr/local/bin'),
    nodeReleaseExecutables: nodeCommandPaths(path.join(targetRoot, 'usr/local/bin')),
    bootUnit: path.join(
      targetRoot,
      'etc/systemd/system/stitchdevkit-apps-reconcile.service',
    ),
    updateUnit: path.join(
      targetRoot,
      'etc/systemd/system/stitchdevkit-apps-update.service',
    ),
    updateTimer: path.join(
      targetRoot,
      'etc/systemd/system/stitchdevkit-apps-update.timer',
    ),
    readServiceUnit: path.join(
      targetRoot,
      'etc/systemd/system/stitchdevkit-node-read.service',
    ),
    bundlePath: null,
    bundleExecutable: null,
    previousBundleExecutable: null,
    residentReadSocket: underNodeRoot(targetRoot, LINUX_RESIDENT_READ_SOCKET),
    nodeObservationSocket: underNodeRoot(targetRoot, NODE_OBSERVATION_SOCKET),
    runtimeOwnerSocket: underNodeRoot(targetRoot, RUNTIME_OWNER_SOCKET),
    consumerUpdateAuthoritySocket: underNodeRoot(
      targetRoot,
      CONSUMER_UPDATE_AUTHORITY_SOCKET,
    ),
    serviceRoot: path.join(targetRoot, 'usr/local/lib/stitchdevkit/services'),
    /* Linux needs none: systemd puts a unit's output in the journal on its own. */
    residentLogRoot: null,
    updateLauncher: null,
    updateLog: null,
    /*
     * Beside the node's state rather than inside it: a publication belongs to
     * whoever published it and never to a node, which has nothing to do with a
     * package going to a registry.
     */
    publicationRoot: path.join(machine.data, 'publications'),
  };
}
