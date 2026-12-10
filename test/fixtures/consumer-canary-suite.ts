import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { publishOnce } from '../../packages/sdk/release/test/fixtures/publish-once.ts';
import { gateInputDigest } from '../../packages/sdk/src/accountability/digests.ts';
import { qualifiedSourceTree } from '../../packages/sdk/test/fixtures/qualified-suite.ts';
import { readSuiteManifest } from '../../scripts/suite-manifest.ts';
import { timedFixture } from './fixture-timing.ts';
import { requireProcess } from './run-process.ts';

const REPOSITORY_ROOT = path.resolve(import.meta.dir, '../..');
const SHARED_CANARY_SUITE_FILE = 'canary-suite.json';
/** How long a test waits for another one packing the same canary suite version. */
const SHARED_CANARY_SUITE_HOLD_LIMIT_MS = 300_000;

async function rewriteVersion(file: string, version: string): Promise<void> {
  const metadata = JSON.parse(await readFile(file, 'utf8'));
  metadata.version = version;
  await json(file, metadata);
}

export function canaryTreeDigest(): Promise<string> {
  return gateInputDigest({
    root: REPOSITORY_ROOT,
    excludedPaths: [],
    excludedPatterns: [],
  });
}

export function packSuite(
  root: string,
  version: string,
  options: { treeDigest?: string } = {},
): Promise<string> {
  return timedFixture(`canary-pack-suite-${version}`, () =>
    packedSuite(root, version, options),
  );
}

async function buildPackedSuite(
  scratch: string,
  version: string,
  treeDigest: string,
): Promise<string> {
  const repositoryRoot = await qualifiedSourceTree(scratch, undefined, {
    packOnly: true,
    treeDigest,
  });
  try {
    const outputRoot = path.join(scratch, 'suite');
    await rewriteVersion(path.join(repositoryRoot, 'package.json'), version);
    await rewriteVersion(path.join(repositoryRoot, 'packages/sdk/package.json'), version);
    await requireProcess(
      ['git', 'add', 'package.json', 'packages/sdk/package.json'],
      repositoryRoot,
    );
    await requireProcess(
      ['git', 'commit', '-q', '--allow-empty', '-m', 'test: snapshot actual DevKit'],
      repositoryRoot,
    );
    const packed = await requireProcess(
      [
        'bun',
        path.join(import.meta.dir, 'pack-suite-entry.ts'),
        repositoryRoot,
        outputRoot,
      ],
      repositoryRoot,
      /*
       * Packing builds the whole suite: a cold library emit and the archive. That is tens of seconds
       * on an idle node and past the one-minute default for a short command while a whole gate runs
       * on every core, so its bound is the one of a build; the test proves the canary, not a time.
       */
      { timeoutMs: 240_000 },
    );
    return JSON.parse(packed).manifestPath;
  } finally {
    await rm(repositoryRoot, { recursive: true, force: true });
  }
}

async function packedSuite(
  root: string,
  version: string,
  options: { treeDigest?: string } = {},
): Promise<string> {
  const ownDigest = options.treeDigest === undefined;
  const tree = options.treeDigest ?? (await canaryTreeDigest());
  const key = createHash('sha256')
    .update(
      [
        'consumer-canary-suite',
        tree,
        version,
        Bun.version,
        process.platform,
        process.arch,
      ].join('\0'),
    )
    .digest('hex')
    .slice(0, 16);
  const shared = path.join(
    os.tmpdir(),
    `devkit-consumer-canary-suite-${process.getuid?.() ?? 'shared'}`,
    `suite-${version}-${key}`,
  );
  await publishOnce(
    shared,
    async (scratch) => {
      const manifestPath = await buildPackedSuite(scratch, version, tree);
      await writeFile(
        path.join(scratch, SHARED_CANARY_SUITE_FILE),
        JSON.stringify({ manifest: path.basename(manifestPath) }),
      );
      if (ownDigest && (await canaryTreeDigest()) !== tree)
        throw new Error(
          'consumer-canary-suite-source-changed: the author tree changed while its suite was packed',
        );
    },
    SHARED_CANARY_SUITE_HOLD_LIMIT_MS,
  );
  const outputRoot = path.join(root, 'suite');
  await cp(path.join(shared, 'suite'), outputRoot, { recursive: true });
  const { manifest } = JSON.parse(
    await readFile(path.join(shared, SHARED_CANARY_SUITE_FILE), 'utf8'),
  );
  return path.join(outputRoot, String(manifest));
}

/** The consumer at the release an earlier install left: the archive where the layout keeps it, and a receipt that holds the signed record. */
export async function installReleaseAlongside(input: {
  root: string;
  manifestPath: string;
}): Promise<{ archive: string; receiptArchive: string }> {
  const suite = await readSuiteManifest(input.manifestPath);
  const entry = suite.packages[0];
  if (!entry) throw new Error('The suite carries no package');
  const directory = path.join(input.root, '.devkit/archives');
  await mkdir(directory, { recursive: true });
  const archive = path.join(directory, entry.archive);
  await copyFile(path.join(path.dirname(input.manifestPath), entry.archive), archive);
  return { archive, receiptArchive: path.relative(input.root, archive) };
}

export async function json(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}
