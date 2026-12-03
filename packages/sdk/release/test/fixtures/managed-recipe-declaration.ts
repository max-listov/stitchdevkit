import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import {
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  fileSha256,
} from '../../../src/index.ts';
import { createTestOrigin, publishSuite } from '../../../test/fixtures/signed-origin.ts';
import type { ManagedRecipeHost } from './managed-recipe-host.ts';

/*
 * The recipe host's project moved to the layout of the second recipe in
 * `docs/architecture/managed-deployment.md`: nothing in `scripts/release` but the declaration, DevKit
 * in the root's one installation, and its pin a signed receipt this staged node approves.
 *
 * The move is a commit of the project, so a release of it is the next revision of a project whose
 * previous revision released with its own runner file, and a rollback returns to that runner.
 */

/** The part of the packer's review-tree manifest a published suite restates. */
const PackedReviewTreeSchema = z.object({
  name: z.string(),
  version: z.string(),
  archive: z.string(),
  sha256: z.string(),
  baseSourceSha: z.string(),
});

/** The root scripts of the declaration layout, as the second recipe names them. */
export const DECLARATION_RECIPE_SCRIPTS = {
  'install:boundaries': 'bun install --frozen-lockfile',
  'release:check': 'devkit-release check',
};

/** The staged node root and the packed DevKit's file name, as the recipe host laid them out. */
export async function recipeHostLayout(
  host: ManagedRecipeHost,
): Promise<{ nodeRoot: string; archive: string }> {
  const nodeRoot = host.environment.DEVKIT_NODE_ROOT;
  if (nodeRoot === undefined) throw new Error('the recipe host stages no node root');
  const archives = (
    await readdir(path.join(host.projectRoot, 'vendor/stitchdevkit'))
  ).filter((name) => name.endsWith('.tgz'));
  if (archives.length !== 1 || archives[0] === undefined)
    throw new Error(
      `the recipe host vendors ${archives.length} DevKit archives, not one`,
    );
  return { nodeRoot, archive: archives[0] };
}

/** Leave `scripts/release` with the declaration alone and install DevKit at the root; nothing is committed. */
export async function moveToDeclarationLayout(
  host: ManagedRecipeHost,
  input: { identityFiles: readonly string[] },
): Promise<void> {
  const { nodeRoot, archive } = await recipeHostLayout(host);
  const release = path.join(host.projectRoot, 'scripts/release');
  for (const file of ['runner.ts', 'package.json', 'bun.lock', 'node_modules'])
    await rm(path.join(release, file), { recursive: true, force: true });
  const declaration = path.join(release, 'declaration.ts');
  const before = await readFile(declaration, 'utf8');
  const identity =
    "candidate: { identityFiles: ['bun.lock', 'scripts/release/bun.lock'] },";
  if (before.split(identity).length !== 2)
    throw new Error('the recipe declaration does not name its identity files once');
  await writeFile(
    declaration,
    before.replace(
      identity,
      `candidate: { identityFiles: ${JSON.stringify(input.identityFiles)} },`,
    ),
  );
  const manifestFile = path.join(host.projectRoot, 'package.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.dependencies = {
    ...manifest.dependencies,
    stitchdevkit: `file:./vendor/stitchdevkit/${archive}`,
  };
  manifest.scripts = { ...manifest.scripts, ...DECLARATION_RECIPE_SCRIPTS };
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  await requireProcess(['bun', 'install', '--ignore-scripts'], host.projectRoot, {
    timeoutMs: 180_000,
  });

  /*
   * The pin: the packed archive published as a suite into an origin whose key this staged node
   * approves, and the receipt holding the signed record. The node restores the archive from that
   * origin by the record, so the record is the published one, not merely a signed one.
   */
  const origin = await createTestOrigin({ root: path.join(host.root, 'origin') });
  const suite = await packedSuiteManifest(host, archive);
  const record = await publishSuite(origin, suite.path, suite.sourceSha);
  await mkdir(path.join(host.projectRoot, '.devkit'), { recursive: true });
  await writeFile(
    path.join(host.projectRoot, '.devkit/dependencies.json'),
    `${JSON.stringify(
      {
        schemaVersion: 6,
        release: record,
        archive: `vendor/stitchdevkit/${archive}`,
        packageFiles: ['package.json'],
      },
      null,
      2,
    )}\n`,
  );
  const publicKeyPath = path.join(host.root, 'origin/trust/public.pem');
  await writeFile(
    path.join(nodeRoot, 'etc/stitchdevkit/origin-profile.json'),
    JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot: origin.originRoot,
      publicKeyPath,
    }),
  );
  /* The node's `apps` runs the one installation there is now. */
  await writeFile(
    host.apps,
    `#!/usr/bin/env bash\nset -euo pipefail\nexec bun ${JSON.stringify(path.join(host.projectRoot, 'node_modules/stitchdevkit/release/src/apps/cli.js'))} "$@"\n`,
  );
}

/** A suite manifest beside the archive the recipe host packed, naming it and its package manifest. */
async function packedSuiteManifest(
  host: ManagedRecipeHost,
  archive: string,
): Promise<{ path: string; sourceSha: string }> {
  /*
   * The packer writes a review-tree manifest for a working tree; an origin publishes committed
   * provenance. The suite names the same archive bytes under the tree's base commit.
   */
  const packedRoot = path.join(host.root, 'archives');
  const reviewed = PackedReviewTreeSchema.parse(
    JSON.parse(await readFile(path.join(packedRoot, `${archive}.manifest.json`), 'utf8')),
  );
  const directory = path.join(host.root, 'suite');
  await mkdir(directory, { recursive: true });
  const archivePath = path.join(directory, archive);
  await copyFile(path.join(packedRoot, archive), archivePath);
  const manifest = `${archive}.manifest.json`;
  const manifestPath = path.join(directory, manifest);
  await writeFile(
    manifestPath,
    `${JSON.stringify({
      name: reviewed.name,
      version: reviewed.version,
      sourceSha: reviewed.baseSourceSha,
      archive,
      sha256: reviewed.sha256,
    })}\n`,
  );
  const suite = createSuiteManifest({
    version: reviewed.version,
    sourceSha: reviewed.baseSourceSha,
    packages: [
      {
        name: DEVKIT_PACKAGE_NAME,
        version: reviewed.version,
        archive,
        manifest,
        sha256: await fileSha256(archivePath),
        manifestSha256: await fileSha256(manifestPath),
      },
    ],
  });
  const suitePath = path.join(
    directory,
    `stitchdevkit-${reviewed.version}.manifest.json`,
  );
  await writeFile(suitePath, `${JSON.stringify(suite, null, 2)}\n`);
  return { path: suitePath, sourceSha: reviewed.baseSourceSha };
}

/** Commit and publish everything the move changed, as one revision. */
export async function commitLayout(
  host: ManagedRecipeHost,
  message: string,
): Promise<string> {
  await git(host.projectRoot, 'add', '--all');
  await git(host.projectRoot, 'commit', '-m', message);
  await git(host.projectRoot, 'push', 'origin', 'main');
  return await git(host.projectRoot, 'rev-parse', 'HEAD');
}
