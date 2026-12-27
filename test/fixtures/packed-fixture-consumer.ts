import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withCompilerSlot } from '../../packages/sdk/src/compiler-admission.ts';
import { compilerThreadArguments } from '../../packages/sdk/src/compiler-threads.ts';
import { packSdkArtifact } from './pack-sdk-artifact.ts';
import { requireProcess } from './run-process.ts';

const repository = path.resolve(import.meta.dir, '../..');
const RELEASE_FIXTURES = path.join(repository, 'packages/sdk/release/test/fixtures');

/**
 * A release fixture as a consumer writes it. In the source tree a fixture names the module that
 * declares each name; outside it only the public subpaths of the package can be named, and the
 * consumer's own typecheck then proves that they export what the fixture uses.
 */
export function bindFixtureToPackage(source: string): string {
  return source
    .replaceAll(
      /'\.\.\/\.\.\/src\/adapters\/[^']+\.ts'/gu,
      "'stitchdevkit/release/adapters'",
    )
    .replaceAll(/'\.\.\/\.\.\/src\/[^']+\.ts'/gu, "'stitchdevkit/release'")
    .replaceAll("'../../../../../test/fixtures/until.ts'", "'./until.ts'");
}

/**
 * A consumer outside the workspace that installs the packed DevKit and runs release test fixtures
 * against it: each fixture is copied beside the install with its source imports rebound to the
 * package's public subpaths, and the consumer typechecks them with the package's own declarations
 * before a test runs one, so a fixture proves the published surface rather than the source tree.
 */
export async function packedFixtureConsumer(input: {
  root: string;
  name: string;
  fixtures: readonly string[];
  installTimeoutMs?: number;
}): Promise<string> {
  const artifact = await packSdkArtifact(
    path.join(repository, 'packages/sdk'),
    path.join(input.root, 'pack'),
  );
  const consumer = path.join(input.root, 'consumer');
  await mkdir(consumer);
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify({
      name: input.name,
      private: true,
      type: 'module',
      dependencies: {
        stitchdevkit: `file:${artifact.archivePath}`,
        '@types/bun': '1.4.5',
      },
    }),
  );
  await requireProcess(
    [process.execPath, 'install', '--ignore-scripts', '--prefer-offline'],
    consumer,
    {
      ...(input.installTimeoutMs ? { timeoutMs: input.installTimeoutMs } : {}),
    },
  );
  let waits = false;
  for (const name of input.fixtures) {
    const source = await readFile(path.join(RELEASE_FIXTURES, name), 'utf8');
    waits ||= source.includes("'../../../../../test/fixtures/until.ts'");
    await writeFile(path.join(consumer, name), bindFixtureToPackage(source));
  }
  if (waits)
    await writeFile(
      path.join(consumer, 'until.ts'),
      await readFile(path.join(repository, 'test/fixtures/until.ts')),
    );
  await writeFile(
    path.join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'Preserve',
        moduleResolution: 'Bundler',
        target: 'ESNext',
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        types: ['bun'],
      },
      include: ['*.ts'],
    }),
  );
  await withCompilerSlot(() =>
    requireProcess(
      [
        process.execPath,
        path.join(repository, 'node_modules/typescript/bin/tsc'),
        '-p',
        'tsconfig.json',
        ...compilerThreadArguments(),
      ],
      consumer,
    ),
  );
  return consumer;
}
