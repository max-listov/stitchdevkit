import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { inspectSelf, loadSelf } from '../accountability/inspect.ts';
import { ambientEnvironmentWith, requireExitZero, runFiniteCommand } from '../command.ts';
import { assertConsumerSdkDependencies } from '../consumer-sdk-dependencies.ts';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { fileSha256, fileSha256OrNull } from '../file-sha256.ts';
import { isMissing } from '../fs-presence.ts';
import { verifyInstalledRelease } from '../installed-release.ts';
import { assertPackedPackageContract } from '../packed-package.ts';
import { verifyDevKitSuite } from '../suite.ts';
import { INSTALL_COMMAND_TIMEOUT_MS } from './budgets.ts';
import { assertConsumerPath } from './paths.ts';
import { assertPassportMigrated } from './plan-passport.ts';
import type { ConsumerUpdatePlan } from './schemas.ts';

type Snapshot = { file: string; content: Uint8Array | null };

async function snapshot(file: string): Promise<Snapshot> {
  const content = await readFile(file).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return { file, content };
}

async function publishText(
  consumerRoot: string,
  file: string,
  content: string,
): Promise<void> {
  await assertConsumerPath(consumerRoot, file, 'publish path');
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.next`;
  try {
    await writeFile(temporary, content);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function publishCopy(
  consumerRoot: string,
  source: string,
  target: string,
): Promise<void> {
  await assertConsumerPath(consumerRoot, target, 'publish path');
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.next`;
  try {
    await copyFile(source, temporary);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function restore(consumerRoot: string, snapshots: Snapshot[]): Promise<void> {
  for (const entry of snapshots.reverse()) {
    await assertConsumerPath(consumerRoot, entry.file, 'rollback path');
    if (entry.content === null) {
      await rm(entry.file, { force: true });
    } else {
      await mkdir(path.dirname(entry.file), { recursive: true });
      await writeFile(entry.file, entry.content);
    }
  }
}

const INSTALL_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Install runs the consumer's own lifecycle scripts, so it has its own deadline. A script
 * helper that outlives the install is not part of the transaction and is stopped with it.
 */
async function installDependencies(
  argv: readonly [string, ...string[]],
  root: string,
  temporary: string,
): Promise<void> {
  /*
   * Bun extracts a package into `.<hash>-<n>.<name>` under its temporary directory before it moves it
   * into the cache, and an install stopped by its deadline leaves that directory behind. In the machine's
   * `/tmp` nothing owns it; under the staging root it goes with the transaction. The staging root is
   * outside the consumer tree, because a whole extracted git dependency is thousands of untracked files.
   */
  await mkdir(temporary, { recursive: true });
  requireExitZero(
    await runFiniteCommand({
      argv,
      cwd: root,
      environment: ambientEnvironmentWith({ BUN_TMPDIR: temporary }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: INSTALL_OUTPUT_MAX_BYTES } },
      timeoutMs: INSTALL_COMMAND_TIMEOUT_MS,
    }),
    argv.join(' '),
  );
}

/** A directory a retired file leaves empty goes with it; the consumer's root, and anything with content, stays. */
async function removeEmptiedDirectories(
  plan: ConsumerUpdatePlan,
  retired: readonly string[],
): Promise<void> {
  const directories = new Set(retired.map((file) => path.dirname(file)));
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
    if (
      directory === plan.consumerRoot ||
      !directory.startsWith(`${plan.consumerRoot}${path.sep}`)
    )
      continue;
    await assertConsumerPath(plan.consumerRoot, directory, 'retired directory');
    try {
      await rmdir(directory);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code !== 'ENOTEMPTY' && !isMissing(error)) throw error;
    }
  }
}

/**
 * The modules a first install moves aside are renamed into the staging root and back, so the
 * two must share a filesystem; a cross-device rename would fail halfway through a rollback.
 */
async function assertSameFilesystem(stagingRoot: string, root: string): Promise<void> {
  const [staging, install] = await Promise.all([stat(stagingRoot), stat(root)]);
  if (staging.dev !== install.dev)
    throw new Error(
      `consumer-update-staging-other-filesystem: ${stagingRoot} and ${root} are on different filesystems, so the existing node_modules cannot be moved aside and back; put the node's consumer update state on the consumer's filesystem`,
    );
}

/**
 * Applies one verified plan to the consumer tree, and rolls every controlled file back when
 * any step fails. The caller owns the exclusive consumer lock and has proved its authority;
 * nothing in here admits itself.
 *
 * Everything the transaction stages — artifacts, moved-aside modules, Bun's extraction directory —
 * lives under `stagingBase`, outside the consumer tree: while it runs, Git and the editor see only the
 * files the update declares, and a rollback that could not finish leaves its recovery files there.
 */
export async function applyLockedConsumerUpdate(
  plan: ConsumerUpdatePlan,
  stagingBase: string,
  bunExecutable = process.execPath,
): Promise<void> {
  /* The suite's quality checks would refuse the passport after the suite is in: refuse it first. */
  assertPassportMigrated(plan);
  for (const [file, expected] of Object.entries(plan.preconditions)) {
    if ((await fileSha256OrNull(file)) !== expected) {
      throw new Error(`Consumer changed after update plan was created: ${file}`);
    }
  }
  for (const file of [
    plan.receiptPath,
    ...plan.retiredFiles,
    ...Object.keys(plan.packageContents),
    ...plan.items.map((item) => item.targetArchive),
  ]) {
    await assertConsumerPath(plan.consumerRoot, file, 'controlled update path');
  }
  for (const root of plan.installRoots) {
    await assertConsumerPath(plan.consumerRoot, root, 'install root');
  }
  const controlledFiles = new Set<string>([
    plan.receiptPath,
    ...plan.retiredFiles,
    ...Object.keys(plan.packageContents),
    ...plan.installRoots.map((root) => path.join(root, 'bun.lock')),
    ...plan.items.map((item) => item.targetArchive),
  ]);
  const snapshots = await Promise.all([...controlledFiles].map(snapshot));
  const attemptedInstallRoots = new Set<string>();
  if (
    stagingBase === plan.consumerRoot ||
    stagingBase.startsWith(`${plan.consumerRoot}${path.sep}`)
  )
    throw new Error(
      `consumer-update-staging-inside-consumer: ${stagingBase} is inside ${plan.consumerRoot}`,
    );
  await mkdirExactMode(stagingBase, { mode: 0o700, recursive: true });
  const stagingRoot = await mkdtemp(path.join(stagingBase, 'update-stage-'));
  const installTemporary = path.join(stagingRoot, 'bun-temporary');
  const initialInstall = plan.previousIdentity.versions.length === 0;
  const installedDirectories: Array<{ target: string; backup: string | null }> = [];
  let keepRecoveryFiles = false;
  try {
    if (initialInstall)
      for (const root of plan.installRoots) await assertSameFilesystem(stagingRoot, root);
    /* The suite is verified where the fetch left it, so what is copied is what was admitted. */
    if (
      (await fileSha256(plan.suiteManifest.source)) !== plan.suiteManifest.expectedSha256
    ) {
      throw new Error('Staged suite manifest disagrees with update plan');
    }
    const stagedSuite = await verifyDevKitSuite(plan.suiteManifest.source);
    if (
      stagedSuite.version !== plan.nextIdentity.version ||
      stagedSuite.sourceSha !== plan.nextIdentity.sourceSha ||
      stagedSuite.suiteDigest !== plan.nextIdentity.suiteDigest
    ) {
      throw new Error('Staged suite identity disagrees with update plan');
    }
    const stagedArtifacts = new Map<string, string>();
    for (const item of plan.items) {
      if (stagedArtifacts.has(item.name)) continue;
      const archive = path.join(stagingRoot, path.basename(item.sourceArchive));
      await copyFile(item.sourceArchive, archive);
      if ((await fileSha256(archive)) !== item.expectedSha256) {
        throw new Error(`${item.name} staged artifact disagrees with update plan`);
      }
      await assertPackedPackageContract({
        archivePath: archive,
        expectedName: item.name,
        expectedVersion: item.expectedVersion,
      });
      stagedArtifacts.set(item.name, archive);
    }
    for (const item of plan.items) {
      const staged = stagedArtifacts.get(item.name);
      if (!staged) throw new Error(`${item.name} staged artifact is unavailable`);
      await publishCopy(plan.consumerRoot, staged, item.targetArchive);
    }
    for (const [file, content] of Object.entries(plan.packageContents)) {
      await publishText(plan.consumerRoot, file, content);
    }
    await publishText(plan.consumerRoot, plan.receiptPath, plan.receiptContent);
    for (const retired of plan.retiredFiles) {
      await assertConsumerPath(plan.consumerRoot, retired, 'cleanup path');
      await rm(retired, { force: true });
    }
    await removeEmptiedDirectories(plan, plan.retiredFiles);
    await verifyInstalledRelease({
      root: plan.consumerRoot,
      publicKeyPem: plan.publicKeyPem,
    });
    for (const root of plan.installRoots) {
      await stat(root);
      if (initialInstall) {
        const target = path.join(root, 'node_modules');
        await assertConsumerPath(plan.consumerRoot, target, 'install modules');
        const backup = path.join(stagingRoot, `modules-${installedDirectories.length}`);
        let moved = false;
        try {
          await rename(target, backup);
          moved = true;
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        installedDirectories.push({ target, backup: moved ? backup : null });
      }
      attemptedInstallRoots.add(root);
      await installDependencies([bunExecutable, 'install'], root, installTemporary);
      await installDependencies(
        [bunExecutable, 'install', '--frozen-lockfile'],
        root,
        installTemporary,
      );
    }
    await assertConsumerSdkDependencies(
      await loadSelf(plan.consumerRoot, { publicKeyPem: plan.publicKeyPem }),
      bunExecutable,
    );
    const inspection = await inspectSelf({
      root: plan.consumerRoot,
      publicKeyPem: plan.publicKeyPem,
    });
    /*
     * An update changes the tree, so no earlier gate run can describe it: with no attestation the state
     * is `unverified`, with one that no longer matches it is `stale`. Anything that still says
     * `verified` would be a claim about bytes this transaction just replaced.
     */
    for (const dependency of inspection.dependencies) {
      if (dependency.state === 'verified') {
        throw new Error(
          `${dependency.name} expected not verified after update, got ${dependency.state}`,
        );
      }
    }
  } catch (error) {
    const recoveryErrors: unknown[] = [];
    try {
      await restore(plan.consumerRoot, snapshots);
    } catch (restoreError) {
      recoveryErrors.push(restoreError);
    }
    for (const directory of installedDirectories.reverse()) {
      try {
        await rm(directory.target, { recursive: true, force: true });
        if (directory.backup) {
          await mkdir(path.dirname(directory.target), { recursive: true });
          await rename(directory.backup, directory.target);
        }
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    for (const root of initialInstall ? [] : attemptedInstallRoots) {
      try {
        await installDependencies(
          [bunExecutable, 'install', '--frozen-lockfile'],
          root,
          installTemporary,
        );
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (recoveryErrors.length > 0) {
      keepRecoveryFiles = true;
      throw new AggregateError(
        [error, ...recoveryErrors],
        `Consumer update failed and rollback was incomplete; recovery files retained at ${stagingRoot}`,
      );
    }
    throw error;
  } finally {
    if (!keepRecoveryFiles) await rm(stagingRoot, { recursive: true, force: true });
  }
}
