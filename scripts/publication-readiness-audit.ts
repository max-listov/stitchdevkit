import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  commandText,
  GitShaSchema,
  orNullWhenAbsent,
  runFiniteCommand,
  Sha256HexSchema,
  withRunScratch,
} from 'stitchdevkit';
import { z } from 'zod';
import { prepareLibraryPackage } from '../packages/sdk/src/package-library.ts';
import {
  CURRENT_PUBLICATION_PATHS,
  inspectPublicationPaths,
} from './publication-privacy.ts';
import { withPublishedDependencyBytes } from './publication-upstream.ts';

export const PublicationReadinessReportSchema = z.strictObject({
  schema: z.literal('publication-readiness-report/v1'),
  sourceHead: GitShaSchema,
  worktreeFingerprint: Sha256HexSchema,
  currentTree: z.object({ status: z.enum(['ready', 'blocked']), findings: z.number() }),
  packages: z.array(
    z.object({
      name: z.string(),
      sha256: Sha256HexSchema,
      status: z.enum(['ready', 'blocked']),
    }),
  ),
  reachableGit: z.object({
    status: z.literal('unreviewed'),
    refs: z.number().int().nonnegative(),
    commits: z.number().int().nonnegative(),
    reason: z.literal('history-content-and-metadata-not-cleared'),
  }),
  releaseAttachments: z.object({
    status: z.literal('unverified'),
    reason: z.literal('remote-release-assets-require-separate-operator-audit'),
  }),
  licensing: z.object({ status: z.literal('unverified') }),
  securityReview: z.object({ status: z.literal('unverified') }),
  verdict: z.literal('not-ready'),
});

/** The audit's own git and pack calls: a listing, an object name or the archive path `bun pm pack` prints. */
const AUDIT_COMMAND_TIMEOUT_MS = 5 * 60_000;
const AUDIT_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

async function command(
  cwd: string,
  argv: readonly [string, ...string[]],
): Promise<string> {
  const outcome = await runFiniteCommand({
    argv,
    cwd,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: AUDIT_OUTPUT_MAX_BYTES } },
    timeoutMs: AUDIT_COMMAND_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0)
    throw new Error(
      `${argv.join(' ')} failed: ${commandText(outcome, 'stderr', { trim: true })}`,
    );
  return commandText(outcome, 'stdout', { trim: true });
}

async function packAndInspect(root: string, packageRoot: string) {
  return withRunScratch({ prefix: 'publication-readiness' }, async (scratch) => {
    const temporary = scratch.root;
    const prepared = await prepareLibraryPackage(
      path.join(root, packageRoot),
      'stitchdevkit',
    );
    try {
      await command(prepared.root, [
        'bun',
        'pm',
        'pack',
        '--ignore-scripts',
        '--gzip-level',
        '6',
        '--destination',
        temporary,
      ]);
    } finally {
      await prepared.release();
    }
    const archives = (await readdir(temporary)).filter((entry) => entry.endsWith('.tgz'));
    if (archives.length !== 1) {
      throw new Error(
        `Expected one packed archive for ${packageRoot}, found ${archives.length}`,
      );
    }
    const archive = path.join(temporary, archives[0] ?? '');
    const bytes = await Bun.file(archive).bytes();
    const unpacked = path.join(temporary, 'unpacked');
    await command(temporary, ['mkdir', '-p', unpacked]);
    await command(temporary, ['tar', '-xzf', archive, '-C', unpacked]);
    const findings = await withPublishedDependencyBytes(
      { root: unpacked, lockfile: path.join(root, 'bun.lock') },
      async (publishedDependencies) =>
        await inspectPublicationPaths({
          root: unpacked,
          paths: ['package'],
          scope: 'packed',
          publishedDependencies,
        }),
    );
    const packageJson = await Bun.file(
      path.join(unpacked, 'package', 'package.json'),
    ).json();
    const status: 'ready' | 'blocked' = findings.length === 0 ? 'ready' : 'blocked';
    return {
      name: z.object({ name: z.string() }).parse(packageJson).name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      status,
    };
  });
}

async function selectedFiles(
  root: string,
  selected: readonly string[],
): Promise<string[]> {
  const output: string[] = [];
  async function visit(relative: string): Promise<void> {
    const target = path.join(root, relative);
    const metadata = await orNullWhenAbsent(() => stat(target));
    if (!metadata) {
      throw new Error(`Publication surface is missing: ${relative}`);
    }
    if (metadata.isFile()) {
      output.push(relative);
      return;
    }
    if (!metadata.isDirectory())
      throw new Error(`Unsupported publication entry: ${relative}`);
    for (const entry of (await readdir(target)).sort()) {
      await visit(path.join(relative, entry));
    }
  }
  for (const relative of selected) await visit(relative);
  return output.sort();
}

async function publicationFingerprint(root: string): Promise<string> {
  const digest = createHash('sha256');
  for (const relative of await selectedFiles(root, CURRENT_PUBLICATION_PATHS)) {
    digest.update(relative);
    digest.update('\0');
    digest.update(await readFile(path.join(root, relative)));
    digest.update('\0');
  }
  return digest.digest('hex');
}

export async function auditPublicationReadiness(root: string) {
  const [
    sourceHead,
    refsText,
    commitsText,
    worktreeFingerprint,
    currentFindings,
    packages,
  ] = await Promise.all([
    command(root, ['git', 'rev-parse', 'HEAD']),
    command(root, ['git', 'for-each-ref', '--format=%(refname)']),
    command(root, ['git', 'rev-list', '--all']),
    publicationFingerprint(root),
    inspectPublicationPaths({
      root,
      paths: CURRENT_PUBLICATION_PATHS,
      exempt: new Set(['test/public-surface.test.ts', 'scripts/publication-privacy.ts']),
    }),
    Promise.all(['packages/sdk'].map((packageRoot) => packAndInspect(root, packageRoot))),
  ]);
  return PublicationReadinessReportSchema.parse({
    schema: 'publication-readiness-report/v1',
    sourceHead,
    worktreeFingerprint,
    currentTree: {
      status: currentFindings.length === 0 ? 'ready' : 'blocked',
      findings: currentFindings.length,
    },
    packages,
    reachableGit: {
      status: 'unreviewed',
      refs: refsText ? refsText.split('\n').length : 0,
      commits: commitsText ? commitsText.split('\n').length : 0,
      reason: 'history-content-and-metadata-not-cleared',
    },
    releaseAttachments: {
      status: 'unverified',
      reason: 'remote-release-assets-require-separate-operator-audit',
    },
    licensing: { status: 'unverified' },
    securityReview: { status: 'unverified' },
    verdict: 'not-ready',
  });
}

if (import.meta.main) {
  process.stdout.write(
    `${JSON.stringify(await auditPublicationReadiness(process.cwd()), null, 2)}\n`,
  );
}
