import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEVKIT_PACKAGE_NAME,
  lstatOrNull,
  presenceOf,
  readdirOrEmpty,
  requireExitZero,
  runFiniteCommand,
} from 'stitchdevkit';
import { readTextOrNull } from 'stitchdevkit/fs';
import { writeFileAtomic } from 'stitchkit/files';
import { ambientEnvironmentWithoutInspector } from '../../packages/sdk/src/command.ts';
import {
  CONSUMER_DEV_BACKUP_REL,
  CONSUMER_DEV_BACKUP_SCHEMA,
  CONSUMER_DEV_TARBALL_DIR_REL,
  type ConsumerDevBackup,
  ConsumerDevBackupSchema,
  consumerDevTarballFilename,
  consumerDevTarballSpecForManifest,
} from '../../packages/sdk/src/consumer-dev-delivery-spec.ts';
import { resolveConsumerInstallRoots } from '../../packages/sdk/src/consumer-install-roots.ts';
import { orderInstallRootsDeepestFirst } from '../../packages/sdk/src/consumer-update/install-order.ts';
import { assertConsumerPath } from '../../packages/sdk/src/consumer-update/paths.ts';
import {
  discoverNpmDevkitDeclarations,
  relativePosix,
} from '../../packages/sdk/src/installed-npm-declarations.ts';
import {
  type ActiveVerifyGuardOptions,
  assertNoActiveVerifyForConsumer,
} from './active-run-guard.ts';
import {
  restoreManifestPreservingEdits,
  rewriteManifestForDevTarball,
} from './consumer-manifest.ts';
import {
  addConsumerDevDeliveryGitExclude,
  removeConsumerDevDeliveryGitExclude,
} from './git-exclude.ts';
import { OUTPUT_LIMIT, PACK_TIMEOUT_MS, type PackedDevBuild } from './pack.ts';

async function runConsumerBunInstall(input: {
  cwd: string;
  frozen: boolean;
  label: string;
}): Promise<void> {
  await rm(path.join(input.cwd, 'node_modules', DEVKIT_PACKAGE_NAME), {
    recursive: true,
    force: true,
  });
  const outcome = await runFiniteCommand({
    argv: ['bun', 'install', ...(input.frozen ? ['--frozen-lockfile'] : [])],
    cwd: input.cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: PACK_TIMEOUT_MS,
  });
  requireExitZero(outcome, `${input.label} (${input.cwd})`);
}

async function resolveDeliveryTargets(
  consumerRoot: string,
  pkgFile: string,
  backupFile: string,
): Promise<{
  readonly packageJson: string;
  readonly bunLock: string | null;
  readonly extraPackageJsons: Record<string, string>;
  readonly extraBunLocks: Record<string, string | null>;
  readonly targetManifests: string[];
  readonly installRoots: string[];
}> {
  if ((await lstatOrNull(backupFile)) !== null) {
    const existing = ConsumerDevBackupSchema.parse(
      JSON.parse(await readFile(backupFile, 'utf8')),
    );
    const extraPackageJsons = { ...(existing.extraPackageJsons ?? {}) };
    const extraBunLocks = { ...(existing.extraBunLocks ?? {}) };
    const extraManifestFiles: string[] = [];
    for (const rel of Object.keys(extraPackageJsons).sort()) {
      const abs = path.resolve(consumerRoot, rel);
      await assertConsumerPath(consumerRoot, abs, 'backed-up package manifest');
      extraManifestFiles.push(abs);
    }
    const extraBoundaryRoots: string[] = [];
    for (const rel of Object.keys(extraBunLocks).sort()) {
      const abs = path.resolve(consumerRoot, rel);
      await assertConsumerPath(consumerRoot, abs, 'backed-up lockfile');
      extraBoundaryRoots.push(path.dirname(abs));
    }
    return {
      packageJson: existing.packageJson,
      bunLock: existing.bunLock,
      extraPackageJsons,
      extraBunLocks,
      targetManifests: [...new Set([pkgFile, ...extraManifestFiles])].sort(),
      installRoots: orderInstallRootsDeepestFirst([consumerRoot, ...extraBoundaryRoots]),
    };
  }

  const discovery = await discoverNpmDevkitDeclarations(consumerRoot);
  const discoveredFiles =
    discovery.status === 'declared'
      ? discovery.declarations.map((entry) => entry.file)
      : discovery.status === 'file-only'
        ? discovery.packageFiles.map((relative) => path.join(consumerRoot, relative))
        : [];
  const targetManifests = [...new Set([pkgFile, ...discoveredFiles])].sort();
  const topology = await resolveConsumerInstallRoots(consumerRoot, targetManifests);
  const installRoots = orderInstallRootsDeepestFirst([consumerRoot, ...topology.roots]);

  const packageJson = await readFile(pkgFile, 'utf8');
  const bunLock = await readTextOrNull(path.join(consumerRoot, 'bun.lock'));
  const extraPackageJsons: Record<string, string> = {};
  for (const file of targetManifests) {
    if (file === pkgFile) continue;
    await assertConsumerPath(consumerRoot, file, 'package manifest');
    extraPackageJsons[relativePosix(consumerRoot, file)] = await readFile(file, 'utf8');
  }
  const extraBunLocks: Record<string, string | null> = {};
  for (const boundary of installRoots) {
    if (boundary === consumerRoot) continue;
    const lockPath = path.join(boundary, 'bun.lock');
    await assertConsumerPath(consumerRoot, lockPath, 'lockfile');
    extraBunLocks[relativePosix(consumerRoot, lockPath)] = await readTextOrNull(lockPath);
  }

  return {
    packageJson,
    bunLock,
    extraPackageJsons,
    extraBunLocks,
    targetManifests,
    installRoots,
  };
}

function isCoveredByAncestorBackup(
  ancestorRoot: string,
  consumerRoot: string,
  backup: ConsumerDevBackup,
): string | null {
  const coveredRelatives = [
    ...Object.keys(backup.extraPackageJsons ?? {}),
    ...Object.keys(backup.extraBunLocks ?? {}),
  ];
  for (const rel of coveredRelatives) {
    const abs = path.resolve(ancestorRoot, rel);
    const dir = path.dirname(abs);
    if (dir === consumerRoot || abs.startsWith(`${consumerRoot}${path.sep}`)) {
      return rel;
    }
  }
  return null;
}

async function assertNotManagedByAncestorDevDelivery(
  consumerRoot: string,
): Promise<void> {
  const realConsumerRoot = await realpath(consumerRoot);
  let ancestor = path.dirname(realConsumerRoot);
  if (ancestor === realConsumerRoot) return;
  while (true) {
    const backupFile = path.join(ancestor, CONSUMER_DEV_BACKUP_REL);
    const stat = await presenceOf(() => lstat(backupFile));
    if (stat.status === 'unavailable') {
      const code =
        stat.cause instanceof Error && 'code' in stat.cause ? stat.cause.code : undefined;
      if (code === 'EACCES' || code === 'EPERM') return;
      if (code !== 'ENOTDIR') throw stat.cause;
    } else if (stat.status === 'ok' && stat.value.isFile()) {
      const backup = ConsumerDevBackupSchema.parse(
        JSON.parse(await readFile(backupFile, 'utf8')),
      );
      const covered = isCoveredByAncestorBackup(ancestor, realConsumerRoot, backup);
      if (covered !== null) {
        throw new Error(
          `dev-delivery-nested-consumer-already-managed: ${consumerRoot} is already managed by active dev-delivery at ancestor ${ancestor} (${covered} in ${backupFile}); deliver to or restore ${ancestor} instead`,
        );
      }
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
}

/** Temporarily install a tree dev tarball into a consumer checkout with reversible backup. */
export async function deliverDevBuildToConsumer(input: {
  consumerRoot: string;
  build: PackedDevBuild;
  confirm: boolean;
  activeVerifyGuard?: ActiveVerifyGuardOptions;
}): Promise<{
  status: 'dry-run' | 'delivered';
  buildHash: string;
  consumerRoot: string;
}> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const pkgFile = path.join(consumerRoot, 'package.json');
  const backupFile = path.join(consumerRoot, CONSUMER_DEV_BACKUP_REL);
  if ((await lstatOrNull(pkgFile)) === null) {
    throw new Error(`dev-delivery-consumer-missing-manifest: ${pkgFile}`);
  }
  await assertNotManagedByAncestorDevDelivery(consumerRoot);
  await assertNoActiveVerifyForConsumer(consumerRoot, input.activeVerifyGuard);
  if (!input.confirm) {
    return { status: 'dry-run', buildHash: input.build.buildHash, consumerRoot };
  }

  const targets = await resolveDeliveryTargets(consumerRoot, pkgFile, backupFile);
  await mkdir(path.dirname(backupFile), { recursive: true });
  const backupPayload: ConsumerDevBackup = ConsumerDevBackupSchema.parse({
    schema: CONSUMER_DEV_BACKUP_SCHEMA,
    buildHash: input.build.buildHash,
    version: input.build.version,
    tarballPath: input.build.tarballPath,
    packageJson: targets.packageJson,
    bunLock: targets.bunLock,
    ...(Object.keys(targets.extraPackageJsons).length > 0
      ? { extraPackageJsons: targets.extraPackageJsons }
      : {}),
    ...(Object.keys(targets.extraBunLocks).length > 0
      ? { extraBunLocks: targets.extraBunLocks }
      : {}),
    installedAt: new Date().toISOString(),
  });
  await writeFileAtomic(backupFile, `${JSON.stringify(backupPayload, null, 2)}\n`, {
    mode: 0o644,
  });
  await addConsumerDevDeliveryGitExclude(consumerRoot);

  const devTarballDir = path.join(consumerRoot, CONSUMER_DEV_TARBALL_DIR_REL);
  await mkdir(devTarballDir, { recursive: true });
  const currentFilename = consumerDevTarballFilename(input.build.buildHash);
  const localTarball = path.join(devTarballDir, currentFilename);
  await writeFile(localTarball, await readFile(input.build.tarballPath));
  for (const entry of await readdirOrEmpty(devTarballDir)) {
    if (entry !== currentFilename && entry.startsWith(`${DEVKIT_PACKAGE_NAME}-dev-`)) {
      await rm(path.join(devTarballDir, entry), { force: true });
    }
  }

  for (const manifestFile of targets.targetManifests) {
    await rewriteManifestForDevTarball({
      consumerRoot,
      manifestFile,
      spec: consumerDevTarballSpecForManifest(
        consumerRoot,
        manifestFile,
        input.build.buildHash,
      ),
    });
  }

  for (const installRoot of targets.installRoots) {
    await runConsumerBunInstall({
      cwd: installRoot,
      frozen: false,
      label: 'bun install dev tarball into consumer',
    });
  }
  return { status: 'delivered', buildHash: input.build.buildHash, consumerRoot };
}

/** Restore a consumer checkout back to its pre-dev `package.json`, `bun.lock` and `node_modules`. */
export async function restoreConsumerDevBuild(input: {
  consumerRoot: string;
  confirm: boolean;
  activeVerifyGuard?: ActiveVerifyGuardOptions;
}): Promise<{
  status: 'dry-run' | 'restored' | 'already-release';
  consumerRoot: string;
}> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const backupFile = path.join(consumerRoot, CONSUMER_DEV_BACKUP_REL);
  if ((await lstatOrNull(backupFile)) === null) {
    return { status: 'already-release', consumerRoot };
  }
  await assertNoActiveVerifyForConsumer(consumerRoot, input.activeVerifyGuard);
  if (!input.confirm) {
    return { status: 'dry-run', consumerRoot };
  }
  const backup = ConsumerDevBackupSchema.parse(
    JSON.parse(await readFile(backupFile, 'utf8')),
  );

  const extraManifestWrites: Array<{ abs: string; content: string }> = [];
  for (const [rel, content] of Object.entries(backup.extraPackageJsons ?? {})) {
    const abs = path.resolve(consumerRoot, rel);
    await assertConsumerPath(consumerRoot, abs, 'backed-up package manifest');
    extraManifestWrites.push({ abs, content });
  }
  const extraLockRestores: Array<{
    abs: string;
    boundary: string;
    content: string | null;
  }> = [];
  for (const [rel, content] of Object.entries(backup.extraBunLocks ?? {})) {
    const abs = path.resolve(consumerRoot, rel);
    await assertConsumerPath(consumerRoot, abs, 'backed-up lockfile');
    extraLockRestores.push({ abs, boundary: path.dirname(abs), content });
  }

  const rootRestored = await restoreManifestPreservingEdits({
    consumerRoot,
    manifestFile: path.join(consumerRoot, 'package.json'),
    backupContent: backup.packageJson,
    buildHash: backup.buildHash,
  });
  const dirtyBoundaries = new Set<string>();
  if (!rootRestored.dependenciesUnchanged) dirtyBoundaries.add(consumerRoot);
  const extraBoundaryDirs = new Set(extraLockRestores.map(({ boundary }) => boundary));
  for (const { abs, content } of extraManifestWrites) {
    const restored = await restoreManifestPreservingEdits({
      consumerRoot,
      manifestFile: abs,
      backupContent: content,
      buildHash: backup.buildHash,
    });
    if (!restored.dependenciesUnchanged) {
      let candidate = path.dirname(abs);
      let owner = consumerRoot;
      while (candidate !== consumerRoot) {
        if (extraBoundaryDirs.has(candidate)) {
          owner = candidate;
          break;
        }
        const parent = path.dirname(candidate);
        if (parent === candidate) break;
        candidate = parent;
      }
      dirtyBoundaries.add(owner);
    }
  }
  const lockPath = path.join(consumerRoot, 'bun.lock');
  if (backup.bunLock !== null) {
    await writeFileAtomic(lockPath, backup.bunLock);
  } else {
    await rm(lockPath, { force: true });
  }
  for (const { abs, content } of extraLockRestores) {
    if (content !== null) {
      await writeFileAtomic(abs, content);
    } else {
      await rm(abs, { force: true });
    }
  }
  await rm(path.join(consumerRoot, CONSUMER_DEV_TARBALL_DIR_REL), {
    recursive: true,
    force: true,
  });
  await rm(backupFile, { force: true });
  await removeConsumerDevDeliveryGitExclude(consumerRoot);

  const frozenByBoundary = new Map<string, boolean>([
    [consumerRoot, backup.bunLock !== null && !dirtyBoundaries.has(consumerRoot)],
    ...extraLockRestores.map(({ boundary, content }): [string, boolean] => [
      boundary,
      content !== null && !dirtyBoundaries.has(boundary),
    ]),
  ]);
  const installPlan = orderInstallRootsDeepestFirst([
    consumerRoot,
    ...extraLockRestores.map(({ boundary }) => boundary),
  ]).map((cwd) => ({ cwd, frozen: frozenByBoundary.get(cwd) ?? false }));
  for (const { cwd, frozen } of installPlan) {
    await runConsumerBunInstall({
      cwd,
      frozen,
      label: 'bun install restore consumer',
    });
  }
  return { status: 'restored', consumerRoot };
}
