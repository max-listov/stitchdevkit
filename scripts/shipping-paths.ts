import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * What a consumer receives, declared once.
 *
 * The packed suite, whose templates a consumer adopts from ride inside it. Repository machinery (the
 * packer, the gates, the readiness script) is deliberately outside: tooling work must never
 * demand a version it does not change for anyone downstream. The release-readiness gate asks
 * git whether these paths moved past their version, and the publication-privacy scan reads
 * them as part of the surface a reader may see, so the two cannot disagree about what ships.
 */
export const SHIPPING_PATHS: readonly string[] = ['packages'];

/** Repository files a reader sees without receiving them in the suite. */
export const REPOSITORY_READABLE_PATHS: readonly string[] = [
  'scripts',
  'test',
  'docs',
  'examples',
  'contrib',
  'README.md',
  'CLAUDE.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.txt',
  'llms.txt',
];

const PACKAGE_DIRECTORY = 'packages/sdk';

/**
 * The files the package declares for its tarball, as repository paths, plus the package README
 * that npm always packs. The
 * package manifest is the one place that says what is packed, so the privacy scan reads it
 * instead of keeping a second list that drifts from it.
 */
export function packedRepositoryPaths(repositoryRoot: string): string[] {
  const manifest: { files: string[] } = JSON.parse(
    readFileSync(path.join(repositoryRoot, PACKAGE_DIRECTORY, 'package.json'), 'utf8'),
  );
  return [
    ...manifest.files.map((entry) => `${PACKAGE_DIRECTORY}/${entry}`),
    `${PACKAGE_DIRECTORY}/README.md`,
  ];
}
