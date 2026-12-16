import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  CONSUMER_DEV_BACKUP_REL,
  CONSUMER_DEV_BACKUP_SCHEMA,
  CONSUMER_DEV_TARBALL_DIR_REL,
  type ConsumerDevBackup,
  ConsumerDevBackupSchema,
  consumerDevTarballFilename,
  consumerDevTarballSpecForManifest,
} from '../consumer-dev-delivery-spec.ts';
import { lstatOrNull, presenceOf, readdirOrEmpty } from '../fs-presence.ts';
import { discoverNpmDevkitDeclarations } from '../installed-npm-declarations.ts';
import { DEVKIT_PACKAGE_NAME } from '../package-identity.ts';
import {
  captureTrialTargets,
  installTrial,
  restoreTrial,
  type TrialTargets,
  trialTargetsOf,
} from './core.ts';
import {
  addConsumerTrialGitExclude,
  removeConsumerTrialGitExclude,
} from './git-exclude.ts';

/** The DevKit build a trial installs: its content hash, the version its tree declares, its archive. */
export interface DevkitTrialBuild {
  readonly buildHash: string;
  readonly version: string;
  readonly tarballPath: string;
}

/** A refusal the caller adds before anything changes, such as a verification running on the consumer. */
type DevkitTrialGuard = (consumerRoot: string) => Promise<void>;

/** The files of a DevKit trial, kept out of the consumer's commits. */
const DEV_DELIVERY_EXCLUDED: readonly string[] = [
  CONSUMER_DEV_BACKUP_REL,
  `${CONSUMER_DEV_TARBALL_DIR_REL}/`,
];

/**
 * What a DevKit trial rewrites: a consumer already on one keeps the bytes the first trial took;
 * a first trial takes every manifest that declares DevKit, and the root one.
 */
async function resolveDeliveryTargets(
  consumerRoot: string,
  backupFile: string,
): Promise<TrialTargets> {
  if ((await lstatOrNull(backupFile)) !== null)
    return trialTargetsOf(
      consumerRoot,
      ConsumerDevBackupSchema.parse(JSON.parse(await readFile(backupFile, 'utf8'))),
    );
  const discovery = await discoverNpmDevkitDeclarations(consumerRoot);
  return captureTrialTargets({
    consumerRoot,
    manifests: [
      path.join(consumerRoot, 'package.json'),
      ...(discovery.status === 'declared'
        ? discovery.declarations.map((entry) => entry.file)
        : discovery.status === 'file-only'
          ? discovery.packageFiles.map((relative) => path.join(consumerRoot, relative))
          : []),
    ],
  });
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
export async function deliverDevkitTrial(input: {
  consumerRoot: string;
  build: DevkitTrialBuild;
  confirm: boolean;
  guard?: DevkitTrialGuard;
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
  await input.guard?.(consumerRoot);
  if (!input.confirm) {
    return { status: 'dry-run', buildHash: input.build.buildHash, consumerRoot };
  }

  const targets = await resolveDeliveryTargets(consumerRoot, backupFile);
  await mkdir(path.dirname(backupFile), { recursive: true });
  const backupPayload: ConsumerDevBackup = ConsumerDevBackupSchema.parse({
    schema: CONSUMER_DEV_BACKUP_SCHEMA,
    buildHash: input.build.buildHash,
    version: input.build.version,
    tarballPath: input.build.tarballPath,
    ...targets.originals,
    installedAt: new Date().toISOString(),
  });
  await writeFileAtomic(backupFile, `${JSON.stringify(backupPayload, null, 2)}\n`, {
    mode: 0o644,
  });
  await addConsumerTrialGitExclude(consumerRoot, DEV_DELIVERY_EXCLUDED);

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

  await installTrial({
    consumerRoot,
    name: DEVKIT_PACKAGE_NAME,
    targets,
    specFor: (manifestFile) =>
      consumerDevTarballSpecForManifest(
        consumerRoot,
        manifestFile,
        input.build.buildHash,
      ),
  });
  return { status: 'delivered', buildHash: input.build.buildHash, consumerRoot };
}

/** Restore a consumer checkout back to its pre-dev `package.json`, `bun.lock` and `node_modules`. */
export async function restoreDevkitTrial(input: {
  consumerRoot: string;
  confirm: boolean;
  guard?: DevkitTrialGuard;
}): Promise<{
  status: 'dry-run' | 'restored' | 'already-release';
  consumerRoot: string;
}> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const backupFile = path.join(consumerRoot, CONSUMER_DEV_BACKUP_REL);
  if ((await lstatOrNull(backupFile)) === null) {
    return { status: 'already-release', consumerRoot };
  }
  await input.guard?.(consumerRoot);
  if (!input.confirm) {
    return { status: 'dry-run', consumerRoot };
  }
  const backup = ConsumerDevBackupSchema.parse(
    JSON.parse(await readFile(backupFile, 'utf8')),
  );
  await restoreTrial({
    consumerRoot,
    name: DEVKIT_PACKAGE_NAME,
    originals: backup,
    specFor: (manifestFile) =>
      consumerDevTarballSpecForManifest(consumerRoot, manifestFile, backup.buildHash),
    cleanup: async () => {
      await rm(path.join(consumerRoot, CONSUMER_DEV_TARBALL_DIR_REL), {
        recursive: true,
        force: true,
      });
      await rm(backupFile, { force: true });
      await removeConsumerTrialGitExclude(consumerRoot, DEV_DELIVERY_EXCLUDED);
    },
  });
  return { status: 'restored', consumerRoot };
}
