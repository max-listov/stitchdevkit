import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * What a consumer receives, declared once.
 *
 * The packed suite, whose templates a consumer adopts from ride inside it. Repository machinery (the
 * packer, the gates, the readiness script) is deliberately outside: tooling work must never
 * demand a version it does not change for anyone downstream. The release-readiness gate asks
 * git whether these paths moved past their version. The publication-privacy scan keeps no list of
 * its own: it reads every file Git lists and the packed archive itself.
 */
/**
 * Sources a release builds into assets beside the package: the node's traffic switch ships as a
 * signed binary per architecture, so a change to it is a change a node receives.
 */
const RELEASE_ASSET_SOURCE_PATHS: readonly string[] = ['traffic-switch'];

export const SHIPPING_PATHS: readonly string[] = [
  'packages',
  ...RELEASE_ASSET_SOURCE_PATHS,
];

const PACKAGE_DIRECTORY = 'packages/sdk';

const PackedManifestSchema = z.object({ files: z.array(z.string()) });

/**
 * The files the package declares for its tarball, as repository paths, plus the package README
 * that npm always packs. The
 * package manifest is the one place that says what is packed, so the privacy scan reads it
 * instead of keeping a second list that drifts from it.
 */
export function packedRepositoryPaths(repositoryRoot: string): string[] {
  const manifest = PackedManifestSchema.parse(
    JSON.parse(
      readFileSync(path.join(repositoryRoot, PACKAGE_DIRECTORY, 'package.json'), 'utf8'),
    ),
  );
  return [
    ...manifest.files.map((entry) => `${PACKAGE_DIRECTORY}/${entry}`),
    `${PACKAGE_DIRECTORY}/README.md`,
  ];
}
