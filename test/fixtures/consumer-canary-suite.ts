import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { qualifiedSourceTree } from '../../packages/sdk/test/fixtures/qualified-suite.ts';
import { readSuiteManifest } from '../../scripts/suite-manifest.ts';
import { timedFixture } from './fixture-timing.ts';
import { requireProcess } from './run-process.ts';

async function rewriteVersion(file: string, version: string): Promise<void> {
  const metadata = JSON.parse(await readFile(file, 'utf8'));
  metadata.version = version;
  await json(file, metadata);
}

export function packSuite(root: string, version: string): Promise<string> {
  return timedFixture(`canary-pack-suite-${version}`, () => packedSuite(root, version));
}

async function packedSuite(root: string, version: string): Promise<string> {
  const repositoryRoot = await qualifiedSourceTree(root);
  try {
    const outputRoot = path.join(root, 'suite');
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
