#!/usr/bin/env -S bun --no-env-file
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { z } from 'zod';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { underNodeRoot } from '../../../src/node-target-root.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import { ConsumerUpdateIssuerProfileSchema } from '../consumer-update/issuer-contract.ts';
import { withDiagnosticCommandOutput } from '../engine/command-output.ts';
import { NodeObservationInstallSchema } from '../node/observation/install-declaration.ts';
import {
  NodeUpdateCancelled,
  NodeUpdateCancelledInstallSchema,
  watchNodeUpdateCancellation,
} from '../node/update/cancellation.ts';
import {
  NodeUpdateAuthoritySchema,
  NodeUpdateSourceSchema,
} from '../node/update/contract.ts';
import {
  candidateProofFailed,
  INSTALL_FAILURE_CODE_LINE,
  installFailureCodeOf,
  NodeUpdateFailedInstallSchema,
} from '../node/update/install-terminal.ts';
import { registerInstalledDevkit } from '../node/update/program-registration.ts';
import { normalizeGithubRepository } from '../node/update/source-github-releases.ts';
import { RuntimeOwnerServiceSchema } from '../runtime/owner/owner-declaration.ts';
import {
  applyNodeTrafficSwitch,
  trafficSwitchAssetOf,
} from './install/traffic-switch.ts';
import { installHostApps } from './install.ts';
import {
  assertReadableEd25519PublicKeyFile,
  formatHostAppsInstallUsage,
  parseHostAppsInstallOptions,
} from './install-cli-options.ts';
import { describeBundleMove, moveToServiceBundle } from './macos-bundle/move.ts';
import { BUNDLE_MOVE_LINE } from './macos-bundle/paths.ts';
import { RouteExposureAddressesSchema } from './profile.ts';

export async function runHostAppsInstallCli(input: {
  args: string[];
  uid?: number;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  packageRoot?: string;
  install?: typeof installHostApps;
  applyTrafficSwitch?: typeof applyNodeTrafficSwitch;
  moveJobs?: typeof moveToServiceBundle;
  write?: (value: string) => void;
}): Promise<number> {
  const platform = input.platform ?? process.platform;
  const parsed = parseHostAppsInstallOptions(input.args);
  if (parsed.help) {
    (input.write ?? console.log)(formatHostAppsInstallUsage());
    return 0;
  }
  if (parsed.registerProgram) {
    const homeDirectory = parsed.homeDirectory ?? input.homeDirectory ?? homedir();
    const targetRoot = path.resolve(parsed.targetRoot ?? '/');
    const rootedHome = underNodeRoot(targetRoot, path.resolve(homeDirectory));
    const commandPath = path.join(rootedHome, '.local', 'bin', 'devkit');
    if ((await lstatOrNull(commandPath)) === null) {
      throw new Error(
        `devkit apps-install: --register-program command does not exist: ${commandPath}`,
      );
    }
    const status = registerInstalledDevkit({
      commandPath,
      homeDirectory,
      targetRoot,
      scope: 'standalone',
    });
    (input.write ?? console.log)(JSON.stringify({ status, command: commandPath }));
    return 0;
  }
  const effectiveUid = input.uid ?? process.getuid?.();
  if (platform !== 'darwin' && effectiveUid !== 0) {
    throw new Error('devkit apps-install requires the host root privilege boundary');
  }
  const expectedAuthority = parsed.expectedAuthority
    ? NodeUpdateAuthoritySchema.parse(
        JSON.parse(await readFile(parsed.expectedAuthority, 'utf8')),
      )
    : undefined;
  let surfaceUpdateSource: z.infer<typeof NodeUpdateSourceSchema> | undefined;
  if (parsed.updateSourceDeclaration) {
    surfaceUpdateSource = NodeUpdateSourceSchema.parse(
      JSON.parse(await readFile(parsed.updateSourceDeclaration, 'utf8')),
    );
  } else if (parsed.githubReleases) {
    if (parsed.updatePublicKey) {
      await assertReadableEd25519PublicKeyFile(
        parsed.updatePublicKey,
        '--update-public-key',
      );
    }
    if (parsed.updateRootPublicKey) {
      await assertReadableEd25519PublicKeyFile(
        parsed.updateRootPublicKey,
        '--update-root-public-key',
      );
    }
    surfaceUpdateSource = NodeUpdateSourceSchema.parse({
      kind: 'github-releases',
      repository: normalizeGithubRepository(parsed.githubReleases),
      ...(parsed.updatePublicKey ? { publicKeyFile: parsed.updatePublicKey } : {}),
      ...(parsed.updateRootPublicKey
        ? { rootPublicKeyFile: parsed.updateRootPublicKey }
        : {}),
    });
  }
  const runtimeOwnerService = parsed.runtimeOwnerDeclaration
    ? RuntimeOwnerServiceSchema.parse(
        JSON.parse(await readFile(parsed.runtimeOwnerDeclaration, 'utf8')),
      )
    : undefined;
  const observation = parsed.nodeObservationDeclaration
    ? NodeObservationInstallSchema.parse(
        JSON.parse(await readFile(parsed.nodeObservationDeclaration, 'utf8')),
      )
    : undefined;
  const exposureAddresses = parsed.exposureAddresses
    ? RouteExposureAddressesSchema.parse(
        JSON.parse(await readFile(parsed.exposureAddresses, 'utf8')),
      )
    : undefined;
  const consumerUpdateIssuer = parsed.consumerUpdateIssuerDeclaration
    ? ConsumerUpdateIssuerProfileSchema.parse(
        JSON.parse(await readFile(parsed.consumerUpdateIssuerDeclaration, 'utf8')),
      )
    : undefined;
  const trafficSwitch = trafficSwitchAssetOf({
    asset: parsed.trafficSwitchAsset,
    sha256: parsed.trafficSwitchSha256,
  });
  const cancellation = parsed.cancellationFile
    ? await watchNodeUpdateCancellation(parsed.cancellationFile)
    : null;
  let switched = false;
  try {
    const receipt = await withDiagnosticCommandOutput(() =>
      (input.install ?? installHostApps)({
        packageRoot: input.packageRoot ?? devkitPackageRoot,
        platform,
        ...((parsed.homeDirectory ?? input.homeDirectory)
          ? { homeDirectory: parsed.homeDirectory ?? input.homeDirectory }
          : {}),
        ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
        ...(expectedAuthority ? { expectedAuthority } : {}),
        ...(surfaceUpdateSource ? { surfaceUpdateSource } : {}),
        ...(cancellation ? { signal: cancellation.signal } : {}),
        onSwitch() {
          switched = true;
        },
        ...(parsed.profileMode ? { profileMode: parsed.profileMode } : {}),
        ...(parsed.nodeId ? { nodeId: parsed.nodeId } : {}),
        ...(parsed.environment ? { environment: parsed.environment } : {}),
        ...(runtimeOwnerService ? { runtimeOwnerService } : {}),
        ...(observation ? { observation } : {}),
        ...(consumerUpdateIssuer ? { consumerUpdateIssuer } : {}),
        ...(exposureAddresses ? { exposureAddresses } : {}),
        ...(parsed.signingIdentity !== undefined
          ? { signingIdentity: parsed.signingIdentity }
          : {}),
        ...(parsed.forceBundle ? { forceBundle: true } : {}),
        ...(parsed.devBuildHash ? { devBuildHash: parsed.devBuildHash } : {}),
        ...(parsed.originRoot && parsed.trustKey
          ? {
              originBinding: {
                originRoot: parsed.originRoot,
                publicKeyPath: parsed.trustKey,
                ...(parsed.allowBehind ? { allowBehind: true } : {}),
              },
            }
          : {}),
      }),
    );
    await (input.applyTrafficSwitch ?? applyNodeTrafficSwitch)({
      platform,
      targetRoot: parsed.targetRoot,
      asset: trafficSwitch,
    });
    /* An update names the machine's own root (`--target-root /`); any other root has no launchd. */
    if (platform === 'darwin' && (parsed.targetRoot ?? '/') === '/' && effectiveUid)
      await moveJobsToInstalledBundle({
        homeDirectory: parsed.homeDirectory ?? input.homeDirectory ?? homedir(),
        uid: effectiveUid,
        move: input.moveJobs ?? moveToServiceBundle,
      });
    (input.write ?? console.log)(JSON.stringify(receipt));
    return 0;
  } catch (error) {
    if (cancellation?.signal.aborted && !switched) throw new NodeUpdateCancelled(error);
    throw error;
  } finally {
    cancellation?.dispose();
  }
}

/**
 * After the node itself is installed and proven: the development jobs follow the bundle to its place.
 * A job that does not come back leaves every job as it was and the bundle at the previous place, so
 * the installation stands and says what to do.
 */
async function moveJobsToInstalledBundle(input: {
  homeDirectory: string;
  uid: number;
  move: typeof moveToServiceBundle;
}): Promise<void> {
  try {
    const moved = await input.move(input);
    for (const line of describeBundleMove(moved))
      console.error(`${BUNDLE_MOVE_LINE}${line}`);
  } catch (error) {
    console.error(
      `${BUNDLE_MOVE_LINE}the development jobs were not moved to the service bundle; run \`devkit apps-install\` again after the cause is fixed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** One terminal DTO on stdout; manager/build/recovery diagnostics stay on stderr. */
export async function runHostAppsInstallProtocol(
  input: Parameters<typeof runHostAppsInstallCli>[0],
): Promise<number> {
  const write = input.write ?? console.log;
  try {
    return await runHostAppsInstallCli(input);
  } catch (error) {
    if (error instanceof NodeUpdateCancelled) {
      write(
        JSON.stringify(
          NodeUpdateCancelledInstallSchema.parse({
            schema: 'node-surface-install-terminal/v1',
            status: 'cancelled',
            phase: 'pre-switch',
          }),
        ),
      );
      return 130;
    }
    write(
      JSON.stringify(
        NodeUpdateFailedInstallSchema.parse({
          schema: 'node-surface-install-terminal/v1',
          status: 'failed',
          selfVerification: candidateProofFailed(error) ? 'failed' : 'not-run',
        }),
      ),
    );
    console.error(error);
    /* Last, after everything the failure and the commands under it printed. */
    const code = installFailureCodeOf(error);
    if (code !== undefined) console.error(`${INSTALL_FAILURE_CODE_LINE}${code}`);
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = await runHostAppsInstallProtocol({ args: Bun.argv.slice(2) });
