import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveConsumerGateDeclaration } from '../accountability/default-gate.ts';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  CONSUMER_RECEIPT_PATH,
  ConsumerReceiptSchema,
  DEVKIT_ARCHIVE_DIRECTORY,
  DEVKIT_TREE_IGNORED,
} from '../accountability/schemas.ts';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { resolveConsumerInstallRoots } from '../consumer-install-roots.ts';
import { assertSuiteDependencies } from '../consumer-sdk-dependencies.ts';
import { assertConsumerSdkTopology } from '../consumer-sdk-topology.ts';
import { fileSha256, fileSha256OrNull } from '../file-sha256.ts';
import { DEVKIT_PACKAGE_NAME, DevKitPackageNameSchema } from '../package-identity.ts';
import { readPackageScripts } from '../package-scripts.ts';
import { readPackedRuntimeGraph } from '../packed-package.ts';
import type { ReleaseOriginEvidence } from '../release-origin-contract.ts';
import { shellQuote } from '../shell-quote.ts';
import type { ReleaseBinding } from '../signed-release-record.ts';
import {
  assertCurrentDevKitSuite,
  readSuiteManifest,
  verifyDevKitSuite,
} from '../suite.ts';
import {
  assertNoUndeclaredSdkImports,
  findUndeclaredSdkImports,
} from './application-imports.ts';
import { updateManifestDependencySpec } from './manifest-edit.ts';
import { assertConsumerPath, consumerPath, fileSpec } from './paths.ts';
import { consumerVerificationCommand, ignoreLine } from './plan.ts';
import {
  ConsumerUpdatePlanSchema,
  DependencySectionSchema,
  PackageSectionsSchema,
  type UpdateItem,
} from './schemas.ts';
import { signedRecordOf } from './signed-record.ts';

export const ConsumerInstallDeclarationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  packages: z
    .array(
      z.strictObject({
        name: DevKitPackageNameSchema,
        packageFile: z.string().min(1),
        section: DependencySectionSchema,
      }),
    )
    .min(1),
});
export type ConsumerInstallDeclaration = z.infer<typeof ConsumerInstallDeclarationSchema>;

/**
 * The ownership of a repository with one installation boundary: DevKit in the `devDependencies`
 * of the root `package.json`. A first installation without `--install` declares this; a repository
 * with several boundaries names them in a file of this shape.
 */
export function defaultConsumerInstallDeclaration(): ConsumerInstallDeclaration {
  return ConsumerInstallDeclarationSchema.parse({
    schemaVersion: 1,
    packages: [
      {
        name: DEVKIT_PACKAGE_NAME,
        packageFile: 'package.json',
        section: 'devDependencies',
      },
    ],
  });
}

/** The scripts a repository usually proves itself by, in the order a gate runs them. */
const PROOF_SCRIPTS: readonly string[] = ['check', 'lint', 'test'];

/**
 * The command that writes the gate declaration of a repository that has none: `scripts` when the
 * caller knows the gates, else the proof scripts its `package.json` declares. The declaration is
 * the repository's own executable policy and is never written by an install; the command names the
 * scripts it would hold, and the operator runs it, so the policy is still the operator's word.
 */
export async function gateDeclarationCommand(
  consumerRoot: string,
  scripts: readonly string[] = [],
): Promise<string> {
  const command = (names: string) =>
    `devkit gate-declaration ${shellQuote(consumerRoot)} --scripts ${names}`;
  if (scripts.length > 0) return command(scripts.join(','));
  /* A manifest that is absent or not JSON names no script; the command still shows its form. */
  const manifest = await readPackageScripts(consumerRoot);
  const declared = PROOF_SCRIPTS.filter(
    (script) => manifest.status === 'read' && manifest.scripts[script] !== undefined,
  );
  return command(declared.length > 0 ? declared.join(',') : '<script>[,<script>…]');
}

/**
 * What a first installation says when it has no gates to be verified by: no declaration, and a
 * `package.json` that gives no default gate either (why, as the resolution says it), and the command
 * that writes a declaration.
 */
export async function missingGateDeclarationMessage(
  consumerRoot: string,
): Promise<string> {
  const resolved = await resolveConsumerGateDeclaration(consumerRoot);
  const why =
    resolved.status === 'missing-default-requirements'
      ? resolved.reason
      : `${CONSUMER_GATE_DECLARATION_PATH} is absent`;
  return `consumer-install-gate-declaration-missing: ${why}. A first installation is verified by the repository's gates: add the scripts, or write ${path.join(consumerRoot, CONSUMER_GATE_DECLARATION_PATH)}, then install again: ${await gateDeclarationCommand(consumerRoot)}`;
}

/** What a first installation with a gate declaration this DevKit cannot read says: where, and how to repair it. */
export function invalidGateDeclarationMessage(consumerRoot: string): string {
  return `consumer-install-gate-declaration-invalid: ${path.join(consumerRoot, CONSUMER_GATE_DECLARATION_PATH)} is not a gate declaration (schemaVersion 1, commands of the form \`bun run <script>\`); correct it, or remove it and write it with \`devkit gate-declaration\`, then install again`;
}

/**
 * Refuses a first installation that has no gates to be verified by. The gates are the ones
 * `devkit-verify --gate` runs: `.devkit/gate.json` when the repository declares it, else the
 * default gate of its `package.json` scripts (`resolveConsumerGateDeclaration`), so a repository
 * with `check` and `test` installs without writing a declaration.
 */
async function assertConsumerGates(consumerRoot: string): Promise<void> {
  const resolved = await resolveConsumerGateDeclaration(consumerRoot);
  if (resolved.status === 'ok') return;
  if (resolved.status === 'missing-default-requirements')
    throw new Error(await missingGateDeclarationMessage(consumerRoot));
  throw new Error(`${invalidGateDeclarationMessage(consumerRoot)} (${resolved.reason})`, {
    cause: resolved.cause,
  });
}

/** First installation uses explicit ownership, never a fabricated previous receipt. */
export async function createConsumerInstallPlan(input: {
  consumerRoot: string;
  suiteManifestPath: string;
  declaration: ConsumerInstallDeclaration;
  releaseOrigin?: ReleaseOriginEvidence | null;
  binding?: Partial<ReleaseBinding>;
}) {
  const declaration = ConsumerInstallDeclarationSchema.parse(input.declaration);
  const consumerRoot = path.resolve(input.consumerRoot);
  const source = path.resolve(input.suiteManifestPath);
  const suite = await readSuiteManifest(source);
  assertCurrentDevKitSuite(suite);
  await verifyDevKitSuite(source);
  const { dependencies: sdkDependencies, peers: sdkPeers } =
    await assertSuiteDependencies({
      suiteRoot: path.dirname(source),
      suite,
    });
  const origin = input.releaseOrigin ?? null;
  if (
    origin?.kind === 'internal' &&
    (origin.version !== suite.version ||
      origin.sourceSha !== suite.sourceSha ||
      origin.suiteDigest !== suite.suiteDigest)
  ) {
    throw new Error('Internal release origin evidence disagrees with the suite');
  }
  const receiptPath = path.join(consumerRoot, CONSUMER_RECEIPT_PATH);
  const vendor = path.join(consumerRoot, DEVKIT_ARCHIVE_DIRECTORY);
  const gate = path.join(consumerRoot, CONSUMER_GATE_DECLARATION_PATH);
  for (const file of [receiptPath, vendor, gate])
    await assertConsumerPath(consumerRoot, file, 'install path');
  if (await fileSha256OrNull(receiptPath))
    throw new Error('Consumer already has a receipt; use update');
  await assertConsumerGates(consumerRoot);
  const names = [...new Set(declaration.packages.map((entry) => entry.name))].sort();
  if (names.join(',') !== DEVKIT_PACKAGE_NAME)
    throw new Error('Install must declare all suite packages');
  const packageContents: Record<string, string> = {};
  const items: UpdateItem[] = [];
  const receiptPackageFiles = new Set<string>();
  const preconditions: Record<string, string | null> = {
    [receiptPath]: null,
    /* A gate derived from package.json stays derived: the install requires the file still absent. */
    [gate]: await fileSha256OrNull(gate),
  };
  const topology = await resolveConsumerInstallRoots(
    consumerRoot,
    declaration.packages.map((entry) => entry.packageFile),
  );
  for (const file of [
    ...topology.manifests,
    ...topology.roots.map((root) => path.join(root, 'bun.lock')),
  ]) {
    await assertConsumerPath(consumerRoot, file, 'install input');
    preconditions[file] = await fileSha256OrNull(file);
  }
  for (const entry of declaration.packages) {
    const artifact = suite.packages.find((item) => item.name === entry.name);
    if (!artifact) throw new Error('Suite package is missing');
    const packageFile = consumerPath(consumerRoot, entry.packageFile, 'packageFile');
    if (path.basename(packageFile) !== 'package.json')
      throw new Error('Install boundary must be package.json');
    await assertConsumerPath(consumerRoot, packageFile, 'packageFile');
    const text = packageContents[packageFile] ?? (await readFile(packageFile, 'utf8'));
    const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(text));
    const sections = PackageSectionsSchema.parse(raw);
    if (Object.values(sections).some((values) => values?.[entry.name] !== undefined)) {
      throw new Error(`Install cannot replace an existing dependency: ${entry.name}`);
    }
    const targetArchive = path.join(vendor, artifact.archive);
    const nextSpec = fileSpec(packageFile, targetArchive);
    const expected = {
      ...raw,
      [entry.section]: {
        ...sections[entry.section],
        [entry.name]: nextSpec,
      },
    };
    packageContents[packageFile] = updateManifestDependencySpec({
      text,
      section: entry.section,
      name: entry.name,
      spec: nextSpec,
      expected,
    });
    preconditions[packageFile] ??= await fileSha256(packageFile);
    await assertConsumerPath(consumerRoot, targetArchive, 'artifact');
    if (await fileSha256OrNull(targetArchive))
      throw new Error(`Install target already exists: ${targetArchive}`);
    preconditions[targetArchive] = null;
    items.push({
      ...entry,
      packageFile,
      previousSpec: null,
      nextSpec,
      sourceArchive: path.join(path.dirname(source), artifact.archive),
      expectedSha256: artifact.sha256,
      expectedSourceSha: suite.sourceSha,
      expectedVersion: suite.version,
      targetArchive,
    });
    receiptPackageFiles.add(entry.packageFile);
  }
  await assertConsumerSdkTopology({
    consumerRoot,
    items,
    packageRoots: topology.packageRoots,
    packageContents,
    sdkDependencies,
    sdkPeers,
  });
  assertNoUndeclaredSdkImports(
    await findUndeclaredSdkImports({ consumerRoot, sdkDependencies }),
  );
  const gitignorePath = path.join(consumerRoot, '.gitignore');
  const gitignoreBefore =
    (await readBoundedRegularFileOrNull(gitignorePath, 1_048_576)) ?? '';
  const ignored = DEVKIT_TREE_IGNORED.reduce(ignoreLine, gitignoreBefore);
  if (ignored !== gitignoreBefore) packageContents[gitignorePath] = ignored;
  preconditions[gitignorePath] = await fileSha256OrNull(gitignorePath);
  const signed = await signedRecordOf({ suite, binding: input.binding ?? {} });
  const archive = items[0]?.targetArchive;
  if (!archive) throw new Error('Install declares no package');
  return ConsumerUpdatePlanSchema.parse({
    consumerRoot,
    receiptPath,
    version: suite.version,
    previousIdentity: { versions: [], sourceShas: [] },
    nextIdentity: {
      version: suite.version,
      sourceSha: suite.sourceSha,
      suiteDigest: suite.suiteDigest,
    },
    releaseOrigin: origin,
    verificationCommand: consumerVerificationCommand(
      consumerRoot,
      items.map((item) => {
        const root = topology.packageRoots.get(item.packageFile);
        if (!root) throw new Error(`Unresolved install boundary: ${item.packageFile}`);
        return { ...item, packageFile: path.join(root, 'package.json') };
      }),
    ),
    qualityPluginsCommand: null,
    suiteManifest: { source, expectedSha256: await fileSha256(source) },
    release: signed.raw,
    publicKeyPem: signed.publicKeyPem,
    retiredFiles: [],
    previousPins: [],
    items,
    packageContents,
    preconditions,
    receiptContent: `${JSON.stringify(
      ConsumerReceiptSchema.parse({
        schemaVersion: 6,
        release: signed.raw,
        archive: path.relative(consumerRoot, archive).replaceAll('\\', '/'),
        packageFiles: [...receiptPackageFiles].sort(),
        runtimeGraphDigest: await readPackedRuntimeGraph(
          path.join(path.dirname(source), suite.packages[0]?.archive ?? ''),
        ),
      }),
      null,
      2,
    )}\n`,
    installRoots: topology.roots,
  });
}
