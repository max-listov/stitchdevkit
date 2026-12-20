import { existsSync } from 'node:fs';
import path from 'node:path';
import { metadataOutput } from './accountability/support.ts';
import type { DoctorCheck } from './doctor-schema.ts';
import { discoverRepositoryPrismaPackages } from './prisma/schema-inspect.ts';
import { PRISMA_FINGERPRINT_FILENAME } from './prisma/sync-plan.ts';

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

const TRACKED_PRISMA_FINGERPRINT_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)prisma-client\.schema\.sha256$/u,
  /(?:^|\/)[^/]*prisma[^/]*\.sha256$/iu,
  /(?:^|\/)\.devkit-prisma-fingerprint\.json$/u,
  /(?:^|\/)source-fingerprint\.json$/u,
];

function isTrackedPrismaFingerprintPath(
  repoRelativePath: string,
  prismaPackageRoots: readonly string[],
): boolean {
  const normalized = toPosix(repoRelativePath);
  if (
    TRACKED_PRISMA_FINGERPRINT_PATTERNS[0]?.test(normalized) ||
    TRACKED_PRISMA_FINGERPRINT_PATTERNS[1]?.test(normalized) ||
    TRACKED_PRISMA_FINGERPRINT_PATTERNS[2]?.test(normalized)
  ) {
    return true;
  }
  if (TRACKED_PRISMA_FINGERPRINT_PATTERNS[3]?.test(normalized)) {
    return prismaPackageRoots.some(
      (pkgRel) => pkgRel === '' || normalized.startsWith(`${pkgRel}/`),
    );
  }
  return false;
}

/**
 * Verify Prisma client hygiene for repositories that declare Prisma schemas:
 * every generated client output directory must be gitignored with zero tracked files,
 * and no schema/client fingerprint marker may be tracked in Git.
 */
export async function prismaDoctorChecks(root: string): Promise<DoctorCheck[]> {
  const packages = await discoverRepositoryPrismaPackages(root);
  if (packages.length === 0) return [];

  const workTree = await metadataOutput(
    ['git', 'rev-parse', '--is-inside-work-tree'],
    root,
  );
  if (workTree.exitCode !== 0 || workTree.output.trim() !== 'true') {
    return [
      {
        id: 'prisma-hygiene',
        status: 'failed',
        blocking: false,
        detail: `cannot judge Prisma output hygiene: ${root} is not a Git work tree`,
      },
    ];
  }

  const checks: DoctorCheck[] = [];
  const prismaPackageRoots: string[] = [];

  for (const pkg of packages) {
    const pkgRel = toPosix(path.relative(root, pkg.packageRoot));
    prismaPackageRoots.push(pkgRel === '.' ? '' : pkgRel);

    for (const outputDir of pkg.outputDirs) {
      const outputRel = toPosix(path.relative(root, outputDir));
      const trackedUnderOutput = await metadataOutput(
        ['git', 'ls-files', '--', `:(literal)${outputRel}`],
        root,
      );
      const trackedFiles = trackedUnderOutput.output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      if (trackedFiles.length > 0) {
        checks.push({
          id: 'prisma-output-ignored',
          status: 'failed',
          blocking: false,
          detail: `Prisma generated output ${outputRel} has ${trackedFiles.length} tracked file(s) in Git; add ${outputRel} to .gitignore and run git rm -r --cached '${outputRel}'`,
        });
        continue;
      }

      const ignored = await metadataOutput(
        ['git', 'check-ignore', '-q', '--', `${outputRel}/`],
        root,
      );
      if (ignored.exitCode !== 0) {
        const probeFile = await metadataOutput(
          [
            'git',
            'check-ignore',
            '-q',
            '--',
            `${outputRel}/${PRISMA_FINGERPRINT_FILENAME}`,
          ],
          root,
        );
        if (probeFile.exitCode !== 0) {
          checks.push({
            id: 'prisma-output-ignored',
            status: 'failed',
            blocking: false,
            detail: `Prisma generated output ${outputRel} is not ignored by .gitignore; add ${outputRel} to .gitignore so generated files and ${PRISMA_FINGERPRINT_FILENAME} stay out of Git`,
          });
        }
      }
    }
  }

  const allTracked = await metadataOutput(['git', 'ls-files'], root);
  if (allTracked.exitCode === 0) {
    const trackedFingerprints = allTracked.output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(
        (file) =>
          file.length > 0 &&
          existsSync(path.join(root, file)) &&
          isTrackedPrismaFingerprintPath(file, prismaPackageRoots),
      );
    for (const file of trackedFingerprints) {
      checks.push({
        id: 'prisma-fingerprint-untracked',
        status: 'failed',
        blocking: false,
        detail: `Prisma schema fingerprint ${file} is tracked in Git (false green after git pull and diff noise); run git rm --cached '${file}' and migrate db:generate to \`devkit prisma generate\``,
      });
    }
  }

  if (checks.length === 0) {
    checks.push({
      id: 'prisma-hygiene',
      status: 'passed',
      blocking: false,
      detail: `Prisma generated output is gitignored and no schema fingerprint is tracked in Git (${packages.length} package${packages.length === 1 ? '' : 's'})`,
    });
  }

  return checks;
}
