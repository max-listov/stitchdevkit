import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFileOrNull } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from './command.ts';
import {
  CONSUMER_DEV_BACKUP_REL,
  consumerDevTarballRelativePath,
  PACKAGE_TRIAL_DIR_REL,
} from './consumer-dev-delivery-spec.ts';
import {
  captureTrialTargets,
  installTrial,
  restoreTrial,
  trialTargetsOf,
} from './consumer-trial/core.ts';
import { deliverDevkitTrial, restoreDevkitTrial } from './consumer-trial/devkit.ts';
import {
  addConsumerTrialGitExclude,
  removeConsumerTrialGitExclude,
} from './consumer-trial/git-exclude.ts';
import { fileSpec } from './consumer-update/paths.ts';
import { isMissing, lstatOrNull, readdirOrEmpty } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import {
  declarationsOf,
  PackageIdentitySchema,
  type PackPackageTree,
  packagePreviewSlug,
  packageTreeSource,
  packPackageTree,
} from './package-preview.ts';
import { SemanticVersionSchema } from './semantic-version.ts';
import { GitShaSchema, Sha256HexSchema } from './wire-primitives.ts';

/*
 * A trial is the archive of a family package's working tree installed into a consumer for a
 * while, never committed with it, and taken back to the bytes the consumer had. The commit-ready
 * form, a preview the consumer releases with, is `previewPackage`; this is the other form of the
 * same command, `devkit preview try` and `devkit preview restore`. DevKit's own trial keeps the
 * files the verifiers of an installed DevKit read (`consumer-trial/devkit.ts`); every package uses
 * the one mechanism of `consumer-trial/core.ts`.
 */

const PACKAGE_TRIAL_SCHEMA = 'package-trial/v1';
const TRIAL_EXCLUDED: readonly string[] = [`${PACKAGE_TRIAL_DIR_REL}/`];
const COMMAND_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT = 1024 * 1024;

const PackageTrialReceiptSchema = z.strictObject({
  schema: z.literal(PACKAGE_TRIAL_SCHEMA),
  name: z.string().min(1),
  /** The version the archive's own manifest declares. */
  version: SemanticVersionSchema,
  /** The archive, relative to the consumer root. */
  archive: z.string().min(1),
  /** SHA-256 of the archive bytes, the identity of the trial. */
  sha256: Sha256HexSchema,
  /** Where the archive came from: a package tree packed here, or an archive its owner handed over. */
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('tree'), commit: GitShaSchema, dirty: z.boolean() }),
    z.strictObject({ kind: z.literal('archive') }),
  ]),
  /** The manifests the trial points at the archive, relative to the consumer root. */
  manifests: z.array(z.string().min(1)).min(1),
  /** The bytes the consumer is given back. */
  packageJson: z.string(),
  bunLock: z.string().nullable(),
  extraPackageJsons: z.record(z.string().min(1), z.string()).optional(),
  extraBunLocks: z.record(z.string().min(1), z.string().nullable()).optional(),
  installedAt: z.string().min(1),
});
type PackageTrialReceipt = z.infer<typeof PackageTrialReceiptSchema>;

/**
 * What a trial asks of whatever moves the checkout. The manifests point at the archive by a
 * relative `file:` path and the archive is kept out of Git, so a stand, a container or a CI job
 * that receives the checkout without it fails `bun install` with ENOENT.
 */
export function trialInstallInputNotice(archive: string): string {
  return `the archive ${archive} is an install input: carry it wherever this checkout installs (a remote stand, a container, CI)`;
}

/** A trial as the consumer holds it, without the bytes it gives back. */
export type PackageTrialState =
  | {
      readonly status: 'active';
      readonly name: string;
      readonly version: string;
      readonly sha256: string | null;
      readonly archive: string;
      /** `trialInstallInputNotice` of the archive: it travels with the checkout. */
      readonly installInput: string;
      readonly installedAt: string;
    }
  | { readonly status: 'invalid'; readonly name: string; readonly reason: string };

function receiptFile(root: string, name: string): string {
  return path.join(root, PACKAGE_TRIAL_DIR_REL, `${packagePreviewSlug(name)}.json`);
}

async function readReceipts(root: string): Promise<PackageTrialReceipt[]> {
  const receipts: PackageTrialReceipt[] = [];
  for (const entry of (
    await readdirOrEmpty(path.join(root, PACKAGE_TRIAL_DIR_REL))
  ).sort()) {
    if (!entry.endsWith('.json')) continue;
    const text = await readBoundedRegularFileOrNull(
      path.join(root, PACKAGE_TRIAL_DIR_REL, entry),
      64 * 1024 * 1024,
    );
    if (text !== null) receipts.push(PackageTrialReceiptSchema.parse(JSON.parse(text)));
  }
  return receipts;
}

async function run(argv: readonly [string, ...string[]], cwd: string, label: string) {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  requireExitZero(outcome, label);
  return commandText(outcome, 'stdout', { trim: false });
}

/** The archive a trial installs: packed from a tree here, or handed over by the package's owner. */
async function trialArchive(input: {
  source: string;
  scratch: string;
  sha256?: string;
  pack?: PackPackageTree;
}): Promise<{
  bytes: Uint8Array;
  name: string;
  version: string;
  source: PackageTrialReceipt['source'];
}> {
  const source = path.resolve(input.source);
  const handed = source.endsWith('.tgz');
  if (
    !handed &&
    PackageIdentitySchema.partial()
      .parse(JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8')))
      .name?.startsWith(DEVKIT_PACKAGE_NAME)
  )
    throw new Error(
      'package-trial-devkit-tree: DevKit is packed by its own checkout: bun run dev:deliver --consumer <dir> --confirm there, or hand its archive to devkit preview try',
    );
  const archivePath = handed
    ? source
    : await packPackageTree(source, input.scratch, input.pack);
  const bytes = new Uint8Array(await readFile(archivePath));
  const sha256 = sha256Hex(bytes);
  if (input.sha256 !== undefined && input.sha256 !== sha256)
    throw new Error(
      `package-trial-archive-mismatch: ${archivePath} has SHA-256 ${sha256}, not the ${input.sha256} its owner named`,
    );
  const identity = PackageIdentitySchema.parse(
    JSON.parse(
      await run(
        ['tar', '-xzOf', archivePath, 'package/package.json'],
        input.scratch,
        `read package/package.json of ${archivePath}`,
      ),
    ),
  );
  return {
    bytes,
    name: identity.name,
    version: identity.version,
    source: handed
      ? { kind: 'archive' }
      : { kind: 'tree', ...(await packageTreeSource(source)) },
  };
}

/** Refuse a trial of `name` while another package is on trial in the consumer: one is given back at a time. */
async function assertNoOtherTrial(root: string, name: string): Promise<void> {
  const others = (await readReceipts(root))
    .map((receipt) => receipt.name)
    .filter((other) => other !== name);
  if (
    name !== DEVKIT_PACKAGE_NAME &&
    (await lstatOrNull(path.join(root, CONSUMER_DEV_BACKUP_REL))) !== null
  )
    others.push(DEVKIT_PACKAGE_NAME);
  if (others.length > 0)
    throw new Error(
      `package-trial-busy: ${root} is trying ${others.join(', ')}; give it back first with devkit preview restore ${root} --confirm`,
    );
}

/**
 * Install the archive of a package tree (or of an archive its owner handed over, checked against
 * `sha256`) into the consumer at `consumerRoot` for a trial: every manifest that declares the
 * package points at it, and the bytes it changes are kept to give back. Nothing of it is offered
 * for a commit, and a release of the consumer is refused while it stands.
 */
export async function tryPackage(input: {
  consumerRoot: string;
  source: string;
  sha256?: string;
  confirm: boolean;
  pack?: PackPackageTree;
}): Promise<{
  status: 'dry-run' | 'installed';
  name: string;
  version: string;
  sha256: string;
  manifests: string[];
  /** The archive the manifests point at, relative to the consumer root. */
  archive: string;
}> {
  const root = path.resolve(input.consumerRoot);
  const scratch = path.join(root, PACKAGE_TRIAL_DIR_REL, `.pack-${process.pid}`);
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  try {
    const archive = await trialArchive({
      source: input.source,
      scratch,
      ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
      ...(input.pack === undefined ? {} : { pack: input.pack }),
    });
    const sha256 = sha256Hex(archive.bytes);
    await assertNoOtherTrial(root, archive.name);
    if (
      (await lstatOrNull(
        path.join(root, '.devkit/previews', `${packagePreviewSlug(archive.name)}.json`),
      )) !== null
    )
      throw new Error(
        `package-trial-preview-active: ${root} releases with a preview of ${archive.name}; retire it with devkit preview retire ${archive.name} --confirm before a trial`,
      );
    if (archive.name === DEVKIT_PACKAGE_NAME) {
      const tarballPath = path.join(scratch, 'stitchdevkit.tgz');
      await writeFileAtomic(tarballPath, archive.bytes, { mode: 0o644 });
      const result = await deliverDevkitTrial({
        consumerRoot: root,
        build: { buildHash: sha256, version: archive.version, tarballPath },
        confirm: input.confirm,
      });
      return {
        status: result.status === 'delivered' ? 'installed' : 'dry-run',
        name: archive.name,
        version: archive.version,
        sha256,
        manifests: ['package.json'],
        archive: consumerDevTarballRelativePath(sha256),
      };
    }
    const previous = await readReceipt(root, archive.name);
    const declared = (await declarationsOf(root, archive.name)).map((one) => one.file);
    const targets = previous
      ? await trialTargetsOf(root, previous, previous.manifests.includes('package.json'))
      : await captureTrialTargets({ consumerRoot: root, manifests: declared });
    const manifests = targets.targetManifests.map((file) => path.relative(root, file));
    if (manifests.length === 0)
      throw new Error(
        `package-trial-undeclared: no manifest of ${root} declares ${archive.name}`,
      );
    const slug = packagePreviewSlug(archive.name);
    const relativeArchive = `${PACKAGE_TRIAL_DIR_REL}/${slug}-${sha256.slice(0, 12)}.tgz`;
    if (!input.confirm)
      return {
        status: 'dry-run',
        name: archive.name,
        version: archive.version,
        sha256,
        manifests,
        archive: relativeArchive,
      };
    await addConsumerTrialGitExclude(root, TRIAL_EXCLUDED);
    await writeFileAtomic(path.join(root, relativeArchive), archive.bytes, {
      mode: 0o644,
    });
    if (previous && previous.archive !== relativeArchive)
      await rm(path.join(root, previous.archive), { force: true });
    await writeFileAtomic(
      receiptFile(root, archive.name),
      `${JSON.stringify(
        PackageTrialReceiptSchema.parse({
          schema: PACKAGE_TRIAL_SCHEMA,
          name: archive.name,
          version: archive.version,
          archive: relativeArchive,
          sha256,
          source: archive.source,
          manifests,
          ...targets.originals,
          installedAt: new Date().toISOString(),
        }),
        null,
        2,
      )}\n`,
      { mode: 0o644 },
    );
    await installTrial({
      consumerRoot: root,
      name: archive.name,
      targets,
      specFor: (file) => fileSpec(file, path.join(root, relativeArchive)),
    });
    return {
      status: 'installed',
      name: archive.name,
      version: archive.version,
      sha256,
      manifests,
      archive: relativeArchive,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
    await removeEmptyTrialDirectory(root);
  }
}

/**
 * Remove `.devkit/trials/` and its Git exclude once no trial is left in it. A release refuses while
 * the directory exists, so a trial that failed before its receipt must not leave it behind empty.
 */
async function removeEmptyTrialDirectory(root: string): Promise<void> {
  const directory = path.join(root, PACKAGE_TRIAL_DIR_REL);
  if ((await lstatOrNull(directory)) === null) return;
  if ((await readdirOrEmpty(directory)).length > 0) return;
  await rm(directory, { recursive: true, force: true });
  await removeConsumerTrialGitExclude(root, TRIAL_EXCLUDED);
}

async function readReceipt(
  root: string,
  name: string,
): Promise<PackageTrialReceipt | null> {
  const text = await readBoundedRegularFileOrNull(
    receiptFile(root, name),
    64 * 1024 * 1024,
  );
  return text === null ? null : PackageTrialReceiptSchema.parse(JSON.parse(text));
}

/** Give back every trial the consumer holds, DevKit's own among them: the bytes it had before each. */
export async function restorePackageTrials(input: {
  consumerRoot: string;
  confirm: boolean;
}): Promise<{ status: 'dry-run' | 'restored' | 'none'; names: string[] }> {
  const root = path.resolve(input.consumerRoot);
  const receipts = await readReceipts(root);
  const devkit = (await lstatOrNull(path.join(root, CONSUMER_DEV_BACKUP_REL))) !== null;
  const names = [
    ...receipts.map((receipt) => receipt.name),
    ...(devkit ? [DEVKIT_PACKAGE_NAME] : []),
  ];
  if (names.length === 0) return { status: 'none', names };
  if (!input.confirm) return { status: 'dry-run', names };
  for (const receipt of receipts)
    await restoreTrial({
      consumerRoot: root,
      name: receipt.name,
      originals: receipt,
      specFor: (file) => fileSpec(file, path.join(root, receipt.archive)),
      cleanup: async () => {
        await rm(path.join(root, receipt.archive), { force: true });
        await rm(receiptFile(root, receipt.name), { force: true });
        await removeEmptyTrialDirectory(root);
      },
    });
  if (devkit) await restoreDevkitTrial({ consumerRoot: root, confirm: true });
  return { status: 'restored', names };
}

/** Every trial the consumer holds, DevKit's own among them, with the archive it installed. */
export async function inspectPackageTrials(
  consumerRoot: string,
): Promise<PackageTrialState[]> {
  const root = path.resolve(consumerRoot);
  const states: PackageTrialState[] = [];
  for (const entry of (
    await readdirOrEmpty(path.join(root, PACKAGE_TRIAL_DIR_REL))
  ).sort()) {
    if (!entry.endsWith('.json')) continue;
    const name = entry.slice(0, -'.json'.length);
    const parsed = PackageTrialReceiptSchema.safeParse(
      JSON.parse(
        (await readBoundedRegularFileOrNull(
          path.join(root, PACKAGE_TRIAL_DIR_REL, entry),
          64 * 1024 * 1024,
        )) ?? 'null',
      ),
    );
    if (!parsed.success) {
      states.push({
        status: 'invalid',
        name,
        reason: `${PACKAGE_TRIAL_DIR_REL}/${entry} is not a ${PACKAGE_TRIAL_SCHEMA} receipt`,
      });
      continue;
    }
    const receipt = parsed.data;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(path.join(root, receipt.archive)));
    } catch (error) {
      if (!isMissing(error)) throw error;
      states.push({
        status: 'invalid',
        name: receipt.name,
        reason: `${receipt.archive} is missing`,
      });
      continue;
    }
    states.push(
      sha256Hex(bytes) === receipt.sha256
        ? {
            status: 'active',
            name: receipt.name,
            version: receipt.version,
            sha256: receipt.sha256,
            archive: receipt.archive,
            installInput: trialInstallInputNotice(receipt.archive),
            installedAt: receipt.installedAt,
          }
        : {
            status: 'invalid',
            name: receipt.name,
            reason: `${receipt.archive} is not the archive the receipt names (${receipt.sha256.slice(0, 12)})`,
          },
    );
  }
  const devkitBackup = await readBoundedRegularFileOrNull(
    path.join(root, CONSUMER_DEV_BACKUP_REL),
    64 * 1024 * 1024,
  );
  if (devkitBackup !== null) {
    const backup = z
      .object({
        buildHash: z.string(),
        version: z.string(),
        tarballPath: z.string(),
        installedAt: z.string(),
      })
      .safeParse(JSON.parse(devkitBackup));
    if (!backup.success)
      states.push({
        status: 'invalid',
        name: DEVKIT_PACKAGE_NAME,
        reason: `${CONSUMER_DEV_BACKUP_REL} does not read`,
      });
    else {
      const archive = consumerDevTarballRelativePath(backup.data.buildHash);
      states.push({
        status: 'active',
        name: DEVKIT_PACKAGE_NAME,
        version: backup.data.version,
        sha256: /^[0-9a-f]{64}$/u.test(backup.data.buildHash)
          ? backup.data.buildHash
          : null,
        archive,
        installInput: trialInstallInputNotice(archive),
        installedAt: backup.data.installedAt,
      });
    }
  }
  return states;
}
