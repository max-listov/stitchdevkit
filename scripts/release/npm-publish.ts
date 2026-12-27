#!/usr/bin/env bun
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { publishTrustedNpmPackages } from 'stitchdevkit/release/npm';
import { fileSha256 } from '../../packages/sdk/src/file-sha256.ts';
import { NPM_WORKFLOW, PACKAGE_NAME } from './publication-stages.ts';

/**
 * The npm half of a DevKit release, run by `.github/workflows/npm-publish.yml` where the trusted
 * publisher lives. It publishes the signed archive of the GitHub Release, not an archive packed
 * here, and it passes over a version the registry already holds with these exact bytes: a
 * workflow started twice for one tag publishes once.
 */
export async function publishSignedArchive(input: {
  releaseDirectory: string;
  tag: string;
  environment: Readonly<Record<string, string | undefined>>;
  publish?: typeof publishTrustedNpmPackages;
}): Promise<void> {
  if (!/^v\d+\.\d+\.\d+$/.test(input.tag))
    throw new Error(`release-npm-tag-invalid: ${input.tag} is not a release tag`);
  const version = input.tag.slice(1);
  const repository = input.environment.GITHUB_REPOSITORY;
  const sha = input.environment.GITHUB_SHA;
  if (!repository || !sha)
    throw new Error(
      'release-npm-context-missing: GITHUB_REPOSITORY and GITHUB_SHA name the repository and the commit of the tag; this runs in the publishing workflow',
    );
  const archivePath = path.join(input.releaseDirectory, `${PACKAGE_NAME}-${version}.tgz`);
  await (input.publish ?? publishTrustedNpmPackages)({
    packages: [
      {
        name: PACKAGE_NAME,
        version,
        archivePath,
        bytes: (await stat(archivePath)).size,
        sha256: await fileSha256(archivePath),
      },
    ],
    source: {
      repository,
      tag: input.tag,
      sha,
      workflowPath: `.github/workflows/${NPM_WORKFLOW}`,
    },
  });
}

if (import.meta.main) {
  const [releaseDirectory, tag] = Bun.argv.slice(2);
  if (releaseDirectory === undefined || tag === undefined) {
    console.error('Usage: bun scripts/release/npm-publish.ts <release-directory> <tag>');
    process.exit(2);
  }
  await publishSignedArchive({
    releaseDirectory: path.resolve(releaseDirectory),
    tag,
    environment: Bun.env,
  });
  console.log(`✓ npm holds the signed archive of ${tag}`);
}
