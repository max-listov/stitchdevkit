import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ignoreMissing, lstatOrNull, orNullWhenAbsent } from '../../../src/index.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { forgetUnpackedBundles } from './desktop-launch-services.ts';
import {
  assertOfflineProfileHolds,
  runOfflineSmoke,
  validateExecutableName,
  validateScratchDirectory,
} from './desktop-offline-smoke.ts';
import {
  type DesktopRelease,
  type PreparedDesktopUpdate,
  PreparedDesktopUpdateSchema,
  semanticVersion,
} from './desktop-release-declaration.ts';
import {
  bundleVersionStep,
  type DesktopReleaseHost,
  type DesktopStepRunner,
  defaultDesktopReleaseHost,
  judgeNotarization,
  notarizationSteps,
  packStep,
  requireStep,
  signingSteps,
  unpackStep,
  updateSignatureStep,
  verifyDesktopBundle,
} from './desktop-release-steps.ts';

const BUILD_TIMEOUT_MS = 60 * 60_000;
const QUERY_TIMEOUT_MS = 60_000;
export const PREPARED_UPDATE_RECEIPT = 'prepared-update.json';

function assertMacos(host: DesktopReleaseHost): void {
  if (host.platform !== 'darwin')
    throw new Error(
      `desktop-release-requires-macos: codesign, notarytool and Gatekeeper exist only on macOS; this is ${host.platform}`,
    );
}

/** The release is built from one committed revision, and it is the same one after the build. */
async function exactSource(projectRoot: string, run: DesktopStepRunner): Promise<string> {
  const head = (
    await requireStep(run, {
      name: 'source revision',
      argv: ['git', 'rev-parse', 'HEAD'],
      cwd: projectRoot,
      timeoutMs: QUERY_TIMEOUT_MS,
    })
  ).stdout.trim();
  const dirty = (
    await requireStep(run, {
      name: 'source state',
      argv: ['git', 'status', '--porcelain', '--untracked-files=no'],
      cwd: projectRoot,
      timeoutMs: QUERY_TIMEOUT_MS,
    })
  ).stdout.trim();
  if (dirty)
    throw new Error(
      `desktop-release-source-dirty: a release is built from a committed revision; these tracked files differ from ${head}:\n${dirty}`,
    );
  return head;
}

async function bundleVersion(appPath: string, run: DesktopStepRunner): Promise<string> {
  return (await requireStep(run, bundleVersionStep(appPath))).stdout.trim();
}

async function sha256(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest('hex');
}

export function desktopUpdatePackageFile(input: {
  id: string;
  version: string;
  platform: string;
}): string {
  return `${input.id}_${input.version}_${input.platform}.app.tar.gz`;
}

/**
 * Verifies a built bundle without changing it: what `prepare` asks of the bundle it signed and
 * of the same bundle unpacked from its update package.
 */
export async function verifyDesktopApplication(input: {
  release: DesktopRelease;
  appPath: string;
  notarized: boolean;
  host?: DesktopReleaseHost;
}): Promise<void> {
  const host = input.host ?? defaultDesktopReleaseHost();
  assertMacos(host);
  await verifyDesktopBundle({
    release: input.release.declaration,
    appPath: input.appPath,
    notarized: input.notarized,
    run: host.run,
  });
}

/**
 * Runs a desktop application's declared offline `smoke` over any built or unpacked `.app` bundle
 * outside `prepareDesktopUpdate`, proving the offline sandbox profile first with the same check
 * `prepare` runs and writing no receipt.
 */
export async function smokeDesktopApplication(input: {
  release: DesktopRelease;
  appPath: string;
  cwd?: string;
  /** Override `release.declaration.executable` when smoking a variant bundle. */
  executable?: string;
  /** Reuse a caller-owned scratch directory instead of allocating a temporary run scratch. */
  scratch?: string;
  /** Skip re-proving the sandbox profile when the caller already ran `assertOfflineProfileHolds`. */
  skipProfileCheck?: boolean;
  host?: DesktopReleaseHost;
}): Promise<{ durationMs: number }> {
  const host = input.host ?? defaultDesktopReleaseHost();
  if (host.platform !== 'darwin')
    throw new Error(
      `desktop-release-requires-macos: sandbox-exec exists only on macOS; this is ${host.platform}`,
    );
  if (!input.appPath.trim())
    throw new Error(
      'desktop-release-bundle-missing: appPath must name an existing .app bundle directory',
    );
  const appPath = path.resolve(input.appPath);
  if (!(await orNullWhenAbsent(() => stat(appPath)))?.isDirectory())
    throw new Error(
      `desktop-release-bundle-missing: ${appPath} does not exist or is not a directory`,
    );
  const scratchRoot =
    input.scratch === undefined ? undefined : validateScratchDirectory(input.scratch);
  const executable =
    input.executable === undefined ? undefined : validateExecutableName(input.executable);
  if (input.skipProfileCheck !== true) await assertOfflineProfileHolds(host);
  const runSmoke = (scratch: string) =>
    runOfflineSmoke({
      release: input.release,
      appPath,
      scratch,
      run: host.run,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(executable === undefined ? {} : { executable }),
    });
  if (scratchRoot !== undefined) return await runSmoke(scratchRoot);
  return await withRunScratch({ prefix: 'devkit-desktop-smoke' }, (scratch) =>
    runSmoke(scratch.root),
  );
}

/**
 * Builds, signs, notarizes, verifies, packs and signs one update, and writes the package and its
 * receipt to `outputDirectory`. Nothing reaches a channel: the receipt is what `publish` hands to
 * the project. Every check that does not need the build runs before it, so a missing identity, a
 * notary profile this machine cannot use or an absent update key refuses in seconds, not after a
 * build of many minutes. The package is unpacked the way the updater unpacks it and verified
 * again: what is published is what was verified.
 */
export async function prepareDesktopUpdate(input: {
  release: DesktopRelease;
  projectRoot: string;
  channel: string;
  version: string;
  notes: string;
  outputDirectory: string;
  /** A build for its own team: signed with the Developer ID and not sent to Apple. */
  signedOnly?: boolean;
  host?: DesktopReleaseHost;
  write?: (line: string) => void;
}): Promise<string> {
  const host = input.host ?? defaultDesktopReleaseHost();
  const write = input.write ?? console.log;
  const { declaration } = input.release;
  const run = host.run;
  const notarized = !input.signedOnly;
  assertMacos(host);
  const version = semanticVersion(input.version);
  const channelUrl = Object.hasOwn(declaration.update.channels, input.channel)
    ? declaration.update.channels[input.channel]
    : undefined;
  if (!channelUrl)
    throw new Error(
      `desktop-release-channel-unknown: ${input.channel}; the declaration names ${Object.keys(declaration.update.channels).join(', ')}`,
    );
  if (!input.notes.trim()) throw new Error('desktop-release-notes-empty');
  const packageFile = desktopUpdatePackageFile({
    id: declaration.id,
    version,
    platform: declaration.update.platform,
  });
  const receiptPath = path.join(input.outputDirectory, PREPARED_UPDATE_RECEIPT);
  const target = path.join(input.outputDirectory, packageFile);
  /*
   * The receipt is what makes a directory hold a prepared update: it is written last, and names
   * the package and its digest. A package beside no receipt is what a prepare left when it was
   * killed between the two, and this prepare replaces it.
   */
  if ((await lstatOrNull(receiptPath)) !== null)
    throw new Error(
      `desktop-release-output-occupied: ${receiptPath} already holds a prepared update`,
    );
  const keyFile = path.join(input.projectRoot, declaration.update.privateKeyFile);
  if (!(await Bun.file(keyFile).exists()))
    throw new Error(
      `desktop-release-update-key-missing: ${keyFile}; its public half is the updater's pubkey in the application configuration`,
    );
  const sourceSha = await exactSource(input.projectRoot, run);
  const identities = await requireStep(run, {
    name: 'signing identity',
    argv: ['security', 'find-identity', '-v', '-p', 'codesigning'],
    timeoutMs: QUERY_TIMEOUT_MS,
  });
  if (!identities.stdout.includes(`"${declaration.signing.identity}"`))
    throw new Error(
      `desktop-release-identity-missing: this keychain holds no valid ${declaration.signing.identity}`,
    );
  if (notarized)
    await requireStep(run, {
      name: 'notary profile',
      argv: [
        'xcrun',
        'notarytool',
        'history',
        '--keychain-profile',
        declaration.notarization.keychainProfile,
        '--output-format',
        'json',
      ],
      timeoutMs: QUERY_TIMEOUT_MS,
    });
  /* Proved before the build, so a Mac whose sandbox does not hold refuses in seconds. */
  await assertOfflineProfileHolds(host);
  write(
    `→ desktop: ${declaration.id} ${version} for ${input.channel} (${channelUrl}), source ${sourceSha.slice(0, 12)}`,
  );

  const command = input.release.build({ version, channel: input.channel, channelUrl });
  await requireStep(run, {
    name: 'build',
    argv: command.argv,
    cwd: input.projectRoot,
    ...(command.environment ? { environment: command.environment } : {}),
    output: 'tail',
    timeoutMs: BUILD_TIMEOUT_MS,
  });
  const appPath = path.join(input.projectRoot, declaration.appBundle);
  if (!(await orNullWhenAbsent(() => stat(appPath)))?.isDirectory())
    throw new Error(
      `desktop-release-bundle-missing: the build left no ${declaration.appBundle}`,
    );
  const built = await bundleVersion(appPath, run);
  if (built !== version)
    throw new Error(
      `desktop-release-version-mismatch: asked for ${version}, the bundle says ${built}`,
    );

  for (const step of signingSteps(declaration, appPath, input.projectRoot))
    await requireStep(run, step);
  write('→ desktop: signed every declared binary and the bundle');

  return withRunScratch({ prefix: 'devkit-desktop-release' }, async (scratch) => {
    const work = scratch.root;
    const unpacked = path.join(work, 'unpacked.noindex');
    let unpackedCreated = false;
    let unpackedForgetAttempted = false;
    let unpackedApp: string | undefined;
    try {
      if (notarized) {
        const steps = notarizationSteps({
          appPath,
          archive: path.join(work, `${path.basename(appPath, '.app')}.zip`),
          keychainProfile: declaration.notarization.keychainProfile,
        });
        await requireStep(run, steps.archive);
        const submission = judgeNotarization(
          (await requireStep(run, steps.submit)).stdout,
        );
        await requireStep(run, steps.staple);
        write(`→ desktop: notarized (submission ${submission.id}) and stapled`);
      }
      await verifyDesktopBundle({ release: declaration, appPath, notarized, run });

      const packagePath = path.join(work, packageFile);
      await requireStep(run, packStep(appPath, packagePath));
      await mkdir(unpacked);
      unpackedCreated = true;
      await requireStep(run, unpackStep(packagePath, unpacked));
      const roots = await readdir(unpacked);
      if (roots.length !== 1 || roots[0] !== path.basename(appPath))
        throw new Error(
          `desktop-release-package-shape: the package root holds ${roots.join(', ') || 'nothing'}, not ${path.basename(appPath)} alone`,
        );
      unpackedApp = path.join(unpacked, path.basename(appPath));
      if ((await bundleVersion(unpackedApp, run)) !== version)
        throw new Error('desktop-release-package-version-mismatch');
      await verifyDesktopBundle({
        release: declaration,
        appPath: unpackedApp,
        notarized,
        run,
      });
      write('→ desktop: the unpacked package verifies as the bundle did');
      const smoke = await runOfflineSmoke({
        release: input.release,
        appPath: unpackedApp,
        scratch: work,
        run,
        cwd: input.projectRoot,
      });
      write(
        `→ desktop: the unpacked application started offline in ${smoke.durationMs} ms`,
      );
      unpackedForgetAttempted = true;
      await forgetUnpackedBundles({
        unpackedDir: unpacked,
        expectedAppPath: unpackedApp,
        run,
      });

      await requireStep(
        run,
        updateSignatureStep({
          release: declaration,
          projectRoot: input.projectRoot,
          packagePath,
          version,
        }),
      );
      const signature = (await Bun.file(`${packagePath}.sig`).text()).trim();
      if ((await exactSource(input.projectRoot, run)) !== sourceSha)
        throw new Error(
          'desktop-release-source-moved: the revision changed while the release was built',
        );

      const packageStat = await stat(packagePath);
      const receipt = PreparedDesktopUpdateSchema.parse({
        schema: 'desktop-prepared-update/v2',
        applicationId: declaration.id,
        channel: input.channel,
        channelUrl,
        version,
        platform: declaration.update.platform,
        sourceSha,
        notes: input.notes,
        packageFile,
        sha256: await sha256(packagePath),
        totalBytes: packageStat.size,
        signature,
        notarized,
        smoke: { offline: true, durationMs: smoke.durationMs },
      } satisfies PreparedDesktopUpdate);

      await mkdir(input.outputDirectory, { recursive: true });
      const packageBytes = new Uint8Array(await Bun.file(packagePath).arrayBuffer());
      await writeFileAtomic(target, packageBytes, { replace: true, mode: 0o644 });
      try {
        await writeFileAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {
          replace: false,
          mode: 0o644,
        });
      } catch (error) {
        await rm(target, { force: true }).catch(ignoreMissing(target));
        throw error;
      }
      write(
        `→ desktop: prepared ${target} (${receipt.sha256.slice(0, 12)}), receipt ${receiptPath}`,
      );
      return receiptPath;
    } finally {
      /* On the happy path `forgetUnpackedBundles` already ran before writing output; here we only clean up after an earlier failure. */
      if (unpackedCreated && !unpackedForgetAttempted) {
        try {
          await forgetUnpackedBundles({
            unpackedDir: unpacked,
            ...(unpackedApp ? { expectedAppPath: unpackedApp } : {}),
            run,
          });
        } catch (cleanupError) {
          write(
            `! desktop: failed to unregister unpacked bundle from LaunchServices: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        }
      }
    }
  });
}

/** A receipt and its package, refused when the bytes are not the ones that were signed. */
export async function loadPreparedDesktopUpdate(receiptPath: string) {
  const raw: unknown = await Bun.file(receiptPath).json();
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'schema' in raw &&
    raw.schema === 'desktop-prepared-update/v1'
  )
    throw new Error(
      `desktop-release-smoke-missing: ${receiptPath} was prepared before the offline start was part of prepare; prepare it again`,
    );
  const receipt = PreparedDesktopUpdateSchema.parse(raw);
  const packagePath = path.join(path.dirname(receiptPath), receipt.packageFile);
  if (
    !(await Bun.file(packagePath).exists()) ||
    Bun.file(packagePath).size !== receipt.totalBytes ||
    (await sha256(packagePath)) !== receipt.sha256
  )
    throw new Error(
      `desktop-release-package-changed: ${packagePath} is not the package the receipt signed`,
    );
  return { receipt, packagePath };
}

/** Hands a prepared update to the project's publisher, after re-hashing it. */
export async function publishPreparedDesktopUpdate(input: {
  release: DesktopRelease;
  receiptPath: string;
}): Promise<PreparedDesktopUpdate> {
  const publish = input.release.publish;
  if (!publish)
    throw new Error(
      "desktop-release-publisher-undeclared: the declaration passes no publish; the channel is the project's server, so the project moves it",
    );
  const delivery = await loadPreparedDesktopUpdate(input.receiptPath);
  const { declaration } = input.release;
  const { receipt } = delivery;
  if (receipt.applicationId !== declaration.id)
    throw new Error(
      `desktop-release-receipt-foreign: the receipt belongs to ${receipt.applicationId}`,
    );
  if (!receipt.notarized)
    throw new Error(
      'desktop-release-not-notarized: a signed-only prepared update cannot be published',
    );
  if (receipt.platform !== declaration.update.platform)
    throw new Error(
      `desktop-release-platform-mismatch: receipt targets ${receipt.platform}, declaration expects ${declaration.update.platform}`,
    );
  const expectedChannelUrl = Object.hasOwn(declaration.update.channels, receipt.channel)
    ? declaration.update.channels[receipt.channel]
    : undefined;
  if (!expectedChannelUrl)
    throw new Error(
      `desktop-release-channel-unknown: ${receipt.channel}; the declaration names ${Object.keys(declaration.update.channels).join(', ')}`,
    );
  if (receipt.channelUrl !== expectedChannelUrl)
    throw new Error(
      `desktop-release-channel-url-mismatch: receipt targets ${receipt.channelUrl}, declaration expects ${expectedChannelUrl} for ${receipt.channel}`,
    );
  await publish(delivery);
  return receipt;
}

/** The static manifest Tauri's updater reads, for a channel that serves one. */
export function tauriUpdateManifest(input: {
  receipt: PreparedDesktopUpdate;
  url: string;
  publishedAt: Date;
}) {
  return {
    version: input.receipt.version,
    notes: input.receipt.notes,
    pub_date: input.publishedAt.toISOString(),
    platforms: {
      [input.receipt.platform]: { signature: input.receipt.signature, url: input.url },
    },
  };
}
