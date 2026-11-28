import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFile } from '../packages/sdk/src/bounded-file.ts';
import { mkdirExactMode } from '../packages/sdk/src/exact-mode-directory.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { completeCoveragePhase } from './coverage-test-report.ts';

const FixtureStartSchema = z.strictObject({
  schema: z.literal('fixture-coverage/v1'),
  id: z.uuid(),
  file: z.string().min(1),
  sourceRoot: z.string().startsWith('/'),
});
const FixtureCoverageSchema = FixtureStartSchema.extend({
  tests: z.number().int().positive(),
  exitCode: z.literal(0),
});

async function physicalDirectory(directory: string): Promise<void> {
  const entry = await lstat(directory);
  if (
    !path.isAbsolute(directory) ||
    !entry.isDirectory() ||
    entry.isSymbolicLink() ||
    (process.getuid && entry.uid !== process.getuid()) ||
    (await realpath(directory)) !== directory
  )
    throw new Error('Fixture coverage directory is not physically owned');
}

function relativeSource(file: string): void {
  if (
    !file ||
    path.isAbsolute(file) ||
    path.normalize(file) !== file ||
    file === '..' ||
    file.startsWith(`..${path.sep}`)
  )
    throw new Error('Fixture coverage source escapes its author root');
}

async function physicalSource(root: string, file: string): Promise<void> {
  relativeSource(file);
  const source = path.join(root, file);
  const entry = await lstat(source);
  if (!entry.isFile() || entry.isSymbolicLink() || (await realpath(source)) !== source)
    throw new Error('Fixture coverage source is not a physical author file');
}

async function fixtureReport(directory: string, sourceRoot: string, file: string) {
  await physicalSource(sourceRoot, file);
  // The shared complete parser receives the same bounded regular-file bytes we read.
  const report = completeCoveragePhase(
    String(
      await readBoundedRegularFile(path.join(directory, 'lcov.info'), 64 * 1024 ** 2),
    ),
    String(
      await readBoundedRegularFile(path.join(directory, 'results.xml'), 8 * 1024 ** 2),
    ),
  );
  if (
    report.skippedCount !== 0 ||
    report.files.length !== 1 ||
    report.files[0]?.file !== file
  )
    throw new Error('Fixture coverage does not prove its complete expected test file');
  for (const match of report.lcov.matchAll(/^SF:(.+)$/gm))
    await physicalSource(sourceRoot, match[1] ?? '');
  return report;
}

/** Only an explicitly instrumented child can contribute coverage to its parent's phase. */
export async function prepareFixtureCoverage(input: {
  phaseDirectory: string;
  sourceRoot: string;
  file: string;
}) {
  await physicalDirectory(input.phaseDirectory);
  const sourceRoot = await realpath(input.sourceRoot);
  await physicalSource(sourceRoot, input.file);
  const children = path.join(input.phaseDirectory, 'fixture-children');
  await mkdirExactMode(children, { recursive: true, mode: 0o700 });
  await physicalDirectory(children);
  const id = randomUUID();
  const directory = path.join(children, id);
  await mkdirExactMode(directory, { recursive: false, mode: 0o700 });
  const identity = { schema: 'fixture-coverage/v1', id, file: input.file, sourceRoot };
  await writeFileAtomic(path.join(directory, 'started.json'), JSON.stringify(identity), {
    replace: false,
    mode: 0o600,
  });
  return {
    directory,
    args: [
      '--coverage',
      '--coverage-reporter=lcov',
      `--coverage-dir=${directory}`,
      '--reporter=junit',
      `--reporter-outfile=${path.join(directory, 'results.xml')}`,
    ],
    async complete(exitCode: number) {
      if (exitCode !== 0) throw new Error(`Fixture coverage child failed: ${exitCode}`);
      const report = await fixtureReport(directory, sourceRoot, input.file);
      const receipt = FixtureCoverageSchema.parse({
        ...identity,
        exitCode,
        tests: report.tests,
      });
      await writeFileAtomic(
        path.join(directory, 'completed.json'),
        JSON.stringify(receipt),
        {
          replace: false,
          mode: 0o600,
        },
      );
    },
  };
}

/** Child JUnit proves completion; the parent wrapper keeps its existing test accounting. */
export async function fixtureCoverage(directory: string, cwd: string): Promise<string> {
  const children = path.join(directory, 'fixture-children');
  let entries: Dirent[];
  try {
    entries = await readdir(children, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return '';
    throw error;
  }
  await physicalDirectory(children);
  const sourceRoot = await realpath(cwd);
  const records: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !z.uuid().safeParse(entry.name).success)
      throw new Error('Fixture coverage contains an unknown child');
    const child = path.join(children, entry.name);
    await physicalDirectory(child);
    const started = FixtureStartSchema.parse(
      JSON.parse(
        String(await readBoundedRegularFile(path.join(child, 'started.json'), 16_384)),
      ),
    );
    const receipt = FixtureCoverageSchema.parse(
      JSON.parse(
        String(await readBoundedRegularFile(path.join(child, 'completed.json'), 16_384)),
      ),
    );
    if (
      receipt.id !== entry.name ||
      receipt.sourceRoot !== sourceRoot ||
      started.id !== receipt.id ||
      started.file !== receipt.file ||
      started.sourceRoot !== receipt.sourceRoot
    )
      throw new Error('Fixture coverage child identity differs from its launched source');
    const report = await fixtureReport(child, sourceRoot, receipt.file);
    if (report.tests !== receipt.tests)
      throw new Error('Fixture coverage child result differs from its completion');
    records.push(report.lcov);
  }
  return records.join('\n');
}
