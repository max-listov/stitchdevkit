import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  commandText,
  DEVKIT_PACKAGE_NAME,
  lstatOrNull,
  readdirOrEmpty,
  requireExitZero,
  runFiniteCommand,
} from 'stitchdevkit';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { ambientEnvironmentWithoutInspector } from '../../packages/sdk/src/command.ts';
import {
  CONSUMER_DEV_BACKUP_REL,
  CONSUMER_PREVIEW_RECEIPT_REL,
  CONSUMER_PREVIEW_RECEIPT_SCHEMA,
  CONSUMER_PREVIEW_TARBALL_DIR_REL,
  type ConsumerPreviewReceipt,
  ConsumerPreviewReceiptSchema,
  consumerDevTarballFilename,
  consumerDevTarballSpecForManifest,
} from '../../packages/sdk/src/consumer-dev-delivery-spec.ts';
import { resolveConsumerInstallRoots } from '../../packages/sdk/src/consumer-install-roots.ts';
import { orderInstallRootsDeepestFirst } from '../../packages/sdk/src/consumer-update/install-order.ts';
import { updateManifestDependencySpec } from '../../packages/sdk/src/consumer-update/manifest-edit.ts';
import { assertConsumerPath } from '../../packages/sdk/src/consumer-update/paths.ts';
import type { DependencySection } from '../../packages/sdk/src/consumer-update/schemas.ts';
import { mkdirExactMode } from '../../packages/sdk/src/exact-mode-directory.ts';
import {
  discoverNpmDevkitDeclarations,
  validateDeclaredPins,
} from '../../packages/sdk/src/installed-npm-declarations.ts';
import {
  type ActiveVerifyGuardOptions,
  assertNoActiveVerifyForConsumer,
} from './active-run-guard.ts';
import { OUTPUT_LIMIT, PACK_TIMEOUT_MS, type PackedDevBuild } from './pack.ts';

const JsonObjectSchema = z.record(z.string(), z.unknown());

const SECTIONS: readonly DependencySection[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

/** The DevKit commit a preview is packed from, and whether the tree carried changes beyond it. */
interface PreviewSource {
  readonly commit: string;
  readonly dirty: boolean;
}

/** Read `PreviewSource` of the DevKit checkout at `repositoryRoot`. */
export async function readPreviewSource(repositoryRoot: string): Promise<PreviewSource> {
  const run = async (args: string[]) => {
    const outcome = await runFiniteCommand({
      argv: ['git', ...args],
      cwd: repositoryRoot,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_LIMIT } },
      timeoutMs: PACK_TIMEOUT_MS,
    });
    requireExitZero(outcome, `git ${args.join(' ')}`);
    return commandText(outcome, 'stdout', { trim: true });
  };
  return {
    commit: await run(['rev-parse', 'HEAD']),
    dirty: (await run(['status', '--porcelain'])).length > 0,
  };
}

async function rewriteDevkitSpec(consumerRoot: string, file: string, spec: string) {
  await assertConsumerPath(consumerRoot, file, 'package manifest');
  const text = await readFile(file, 'utf8');
  const parsed = JsonObjectSchema.parse(JSON.parse(text));
  const section = SECTIONS.find((one) => {
    const group = parsed[one];
    return typeof group === 'object' && group !== null && DEVKIT_PACKAGE_NAME in group;
  });
  if (!section)
    throw new Error(
      `devkit-preview-manifest-invalid: ${file} does not declare ${DEVKIT_PACKAGE_NAME}`,
    );
  const group = {
    ...JsonObjectSchema.parse(parsed[section]),
    [DEVKIT_PACKAGE_NAME]: spec,
  };
  await writeFileAtomic(
    file,
    updateManifestDependencySpec({
      text,
      section,
      name: DEVKIT_PACKAGE_NAME,
      spec,
      expected: { ...parsed, [section]: group },
    }),
  );
}

/**
 * Install a DevKit preview into a consumer: the archive of the working tree, committed with the
 * consumer under `vendor/stitchdevkit/`, every manifest that pins DevKit pointed at it, and
 * `.devkit/devkit-preview.json` naming its bytes and source. The consumer releases with it like with
 * a published version, and `devkit consumer-update` takes it back to npm once DevKit publishes.
 */
async function deliverDevkitPreviewToConsumer(input: {
  consumerRoot: string;
  build: PackedDevBuild;
  source: PreviewSource;
  confirm: boolean;
  activeVerifyGuard?: ActiveVerifyGuardOptions;
}): Promise<{
  status: 'dry-run' | 'previewed';
  kind: 'preview';
  buildHash: string;
  consumerRoot: string;
  archive: string;
}> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const archiveName = consumerDevTarballFilename(input.build.buildHash, 'preview');
  const archive = `${CONSUMER_PREVIEW_TARBALL_DIR_REL}/${archiveName}`;
  if ((await lstatOrNull(path.join(consumerRoot, 'package.json'))) === null)
    throw new Error(
      `dev-delivery-consumer-missing-manifest: ${consumerRoot}/package.json`,
    );
  if ((await lstatOrNull(path.join(consumerRoot, CONSUMER_DEV_BACKUP_REL))) !== null)
    throw new Error(
      `devkit-preview-dev-delivery-active: ${consumerRoot} runs a temporary dev-delivery build; run dev:restore --consumer ${consumerRoot} --confirm first`,
    );
  await assertNoActiveVerifyForConsumer(consumerRoot, input.activeVerifyGuard);
  /* The pins are read as the verifiers read them, so a preview starts from a checkout they accept. */
  const discovery = await discoverNpmDevkitDeclarations(consumerRoot);
  if (discovery.status !== 'declared')
    throw new Error(
      `devkit-preview-consumer-unpinned: ${consumerRoot} pins ${DEVKIT_PACKAGE_NAME} from no npm version (${discovery.status})`,
    );
  const validated = validateDeclaredPins(discovery.declarations, {
    ...(discovery.devDelivery ? { devDelivery: discovery.devDelivery } : {}),
    ...(discovery.boundaryDevDeliveries
      ? { boundaryDevDeliveries: discovery.boundaryDevDeliveries }
      : {}),
  });
  const npmVersion =
    discovery.devDelivery?.kind === 'preview'
      ? discovery.devDelivery.backedUpVersion
      : validated.version;
  if (!input.confirm)
    return {
      status: 'dry-run',
      kind: 'preview',
      buildHash: input.build.buildHash,
      consumerRoot,
      archive,
    };

  const directory = path.join(consumerRoot, CONSUMER_PREVIEW_TARBALL_DIR_REL);
  /* A committed tree is read by the gate account too, whatever the umask of whoever ran this. */
  await mkdirExactMode(directory, { mode: 0o755, recursive: true });
  await writeFileAtomic(
    path.join(directory, archiveName),
    new Uint8Array(await readFile(input.build.tarballPath)),
    { mode: 0o644 },
  );
  for (const entry of await readdirOrEmpty(directory))
    if (entry !== archiveName && entry.startsWith(`${DEVKIT_PACKAGE_NAME}-preview-`))
      await rm(path.join(directory, entry), { force: true });

  for (const file of validated.absolutePackageFiles)
    await rewriteDevkitSpec(
      consumerRoot,
      file,
      consumerDevTarballSpecForManifest(
        consumerRoot,
        file,
        input.build.buildHash,
        'preview',
      ),
    );

  const receipt: ConsumerPreviewReceipt = ConsumerPreviewReceiptSchema.parse({
    schema: CONSUMER_PREVIEW_RECEIPT_SCHEMA,
    version: input.build.version,
    buildHash: input.build.buildHash,
    npmVersion,
    source: input.source,
    installedAt: new Date().toISOString(),
  });
  const receiptFile = path.join(consumerRoot, CONSUMER_PREVIEW_RECEIPT_REL);
  await mkdir(path.dirname(receiptFile), { recursive: true });
  await writeFileAtomic(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`, {
    mode: 0o644,
  });

  const topology = await resolveConsumerInstallRoots(
    consumerRoot,
    validated.absolutePackageFiles,
  );
  for (const cwd of orderInstallRootsDeepestFirst([consumerRoot, ...topology.roots])) {
    await rm(path.join(cwd, 'node_modules', DEVKIT_PACKAGE_NAME), {
      recursive: true,
      force: true,
    });
    const outcome = await runFiniteCommand({
      argv: ['bun', 'install'],
      cwd,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: OUTPUT_LIMIT } },
      timeoutMs: PACK_TIMEOUT_MS,
    });
    requireExitZero(outcome, `bun install DevKit preview (${cwd})`);
  }
  return {
    status: 'previewed',
    kind: 'preview',
    buildHash: input.build.buildHash,
    consumerRoot,
    archive,
  };
}

/**
 * One preview into several consumers. Every consumer is judged before the first is written: a
 * refusal of the seventh once left six consumers on the new archive and the rest on the old one.
 */
export async function deliverDevkitPreviewToConsumers(input: {
  consumerRoots: readonly string[];
  build: PackedDevBuild;
  source: PreviewSource;
  confirm: boolean;
  activeVerifyGuard?: ActiveVerifyGuardOptions;
}): Promise<Array<Awaited<ReturnType<typeof deliverDevkitPreviewToConsumer>>>> {
  const judged = [];
  for (const consumerRoot of input.consumerRoots)
    judged.push(
      await deliverDevkitPreviewToConsumer({
        consumerRoot,
        build: input.build,
        source: input.source,
        confirm: false,
        ...(input.activeVerifyGuard
          ? { activeVerifyGuard: input.activeVerifyGuard }
          : {}),
      }),
    );
  if (!input.confirm) return judged;
  const delivered = [];
  for (const consumerRoot of input.consumerRoots)
    delivered.push(
      await deliverDevkitPreviewToConsumer({
        consumerRoot,
        build: input.build,
        source: input.source,
        confirm: true,
        ...(input.activeVerifyGuard
          ? { activeVerifyGuard: input.activeVerifyGuard }
          : {}),
      }),
    );
  return delivered;
}
