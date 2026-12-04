import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEVKIT_PACKAGE_NAME,
  isMissing,
  lstatOrNull,
  requireExitZero,
  runFiniteCommand,
} from 'stitchdevkit';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { ambientEnvironmentWithoutInspector } from '../../packages/sdk/src/command.ts';
import { OUTPUT_LIMIT, PACK_TIMEOUT_MS, type PackedDevBuild } from './pack.ts';

const CONSUMER_DEV_BACKUP_REL = '.devkit/dev-delivery-restore.json';

const ConsumerDevBackupSchema = z.strictObject({
  schema: z.literal('consumer-dev-delivery-backup/v1'),
  buildHash: z.string().min(8),
  version: z.string().min(1),
  tarballPath: z.string().startsWith('/'),
  packageJson: z.string(),
  bunLock: z.string().nullable(),
  installedAt: z.string().min(1),
});

/** Temporarily install a tree dev tarball into a consumer checkout with reversible backup. */
export async function deliverDevBuildToConsumer(input: {
  consumerRoot: string;
  build: PackedDevBuild;
  confirm: boolean;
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
  if (!input.confirm) {
    return { status: 'dry-run', buildHash: input.build.buildHash, consumerRoot };
  }
  const existingBackup = await lstatOrNull(backupFile);
  if (existingBackup === null) {
    const packageJson = await readFile(pkgFile, 'utf8');
    const bunLock = await readFile(path.join(consumerRoot, 'bun.lock'), 'utf8').catch(
      (error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      },
    );
    await mkdir(path.dirname(backupFile), { recursive: true });
    await writeFileAtomic(
      backupFile,
      `${JSON.stringify(
        ConsumerDevBackupSchema.parse({
          schema: 'consumer-dev-delivery-backup/v1',
          buildHash: input.build.buildHash,
          version: input.build.version,
          tarballPath: input.build.tarballPath,
          packageJson,
          bunLock,
          installedAt: new Date().toISOString(),
        }),
        null,
        2,
      )}\n`,
      { mode: 0o644 },
    );
  }
  const devTarballDir = path.join(consumerRoot, '.devkit/dev-tarballs');
  await mkdir(devTarballDir, { recursive: true });
  const localTarball = path.join(
    devTarballDir,
    `${DEVKIT_PACKAGE_NAME}-dev-${input.build.buildHash.slice(0, 12)}.tgz`,
  );
  await writeFile(localTarball, await readFile(input.build.tarballPath));
  const installed = await runFiniteCommand({
    argv: ['bun', 'add', '--dev', `file:${path.relative(consumerRoot, localTarball)}`],
    cwd: consumerRoot,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: PACK_TIMEOUT_MS,
  });
  requireExitZero(installed, 'bun add dev tarball into consumer');
  return { status: 'delivered', buildHash: input.build.buildHash, consumerRoot };
}

/** Restore a consumer checkout back to its pre-dev `package.json`, `bun.lock` and `node_modules`. */
export async function restoreConsumerDevBuild(input: {
  consumerRoot: string;
  confirm: boolean;
}): Promise<{
  status: 'dry-run' | 'restored' | 'already-release';
  consumerRoot: string;
}> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const backupFile = path.join(consumerRoot, CONSUMER_DEV_BACKUP_REL);
  if ((await lstatOrNull(backupFile)) === null) {
    return { status: 'already-release', consumerRoot };
  }
  if (!input.confirm) {
    return { status: 'dry-run', consumerRoot };
  }
  const backup = ConsumerDevBackupSchema.parse(
    JSON.parse(await readFile(backupFile, 'utf8')),
  );
  await writeFileAtomic(path.join(consumerRoot, 'package.json'), backup.packageJson);
  const lockPath = path.join(consumerRoot, 'bun.lock');
  if (backup.bunLock !== null) {
    await writeFileAtomic(lockPath, backup.bunLock);
  } else {
    await rm(lockPath, { force: true });
  }
  await rm(path.join(consumerRoot, '.devkit/dev-tarballs'), {
    recursive: true,
    force: true,
  });
  await rm(backupFile, { force: true });
  const restored = await runFiniteCommand({
    argv: ['bun', 'install', ...(backup.bunLock !== null ? ['--frozen-lockfile'] : [])],
    cwd: consumerRoot,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: PACK_TIMEOUT_MS,
  });
  requireExitZero(restored, 'bun install restore consumer');
  return { status: 'restored', consumerRoot };
}
