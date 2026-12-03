import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import metadata from '../package.json';
import { loadSelf } from '../src/accountability/inspect.ts';
import { inspectConsumerSdkDependencies } from '../src/consumer-sdk-dependencies.ts';
import {
  type ConsumerInstallDeclaration,
  createConsumerInstallPlan,
} from '../src/consumer-update/install.ts';
import { DEVKIT_PACKAGE_NAME, type DevKitPackageName } from '../src/package-identity.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { packNextPatchStitchkit } from './fixtures/isolated-sdk-update-case.ts';
import { mixedRuntimeProgram } from './fixtures/mixed-runtime-program.ts';
import { archivedQualifiedSuite } from './fixtures/qualified-suite.ts';
import { createTestOrigin, publishSuite } from './fixtures/signed-origin.ts';

const tempRoot = temporaryRoots();

test('an older qualified tool graph accepts a newer application and its native loader', async () => {
  const root = await tempRoot('devkit-qualified-reverse-');
  const toolStitchkit = metadata.dependencies.stitchkit;
  const [qualified, newerStitchkit] = await Promise.all([
    archivedQualifiedSuite(path.join(root, 'suite')),
    packNextPatchStitchkit(root, toolStitchkit),
  ]);
  const origin = await createTestOrigin();
  await publishSuite(origin, qualified.manifestPath);
  const consumerRoot = path.join(root, 'consumer');
  await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
  await mkdir(path.join(consumerRoot, 'scripts/release'), { recursive: true });
  await writeFile(
    path.join(consumerRoot, 'package.json'),
    JSON.stringify({
      name: 'newer-application',
      type: 'module',
      private: true,
      dependencies: { stitchkit: `file:${newerStitchkit.archivePath}` },
    }),
  );
  await writeFile(
    path.join(consumerRoot, 'scripts/release/package.json'),
    JSON.stringify({
      name: 'older-tool',
      type: 'module',
      private: true,
    }),
  );
  await writeFile(
    path.join(consumerRoot, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun --version'] }),
  );
  await requireProcess(['git', 'init', '-q'], consumerRoot);
  const declaration: ConsumerInstallDeclaration = {
    schemaVersion: 1,
    packages: [
      {
        name: DEVKIT_PACKAGE_NAME,
        packageFile: 'scripts/release/package.json',
        section: 'devDependencies',
      },
      ...(['stitchdevkit'] satisfies DevKitPackageName[]).map<
        ConsumerInstallDeclaration['packages'][number]
      >((name) => ({
        name,
        packageFile: 'package.json',
        section: 'devDependencies',
      })),
    ],
  };
  expect(
    (
      await applyPlanUnderTest(
        await createConsumerInstallPlan({
          consumerRoot,
          suiteManifestPath: qualified.manifestPath,
          declaration,
          binding: origin.binding,
        }),
      )
    ).mode,
  ).toBe('applied');
  expect(
    await inspectConsumerSdkDependencies(
      await loadSelf(consumerRoot, { publicKeyPem: origin.publicKeyPem }),
    ),
  ).toMatchObject({ status: 'passed', blocking: false });
  const tooling = JSON.parse(
    await readFile(
      path.join(
        consumerRoot,
        'node_modules/stitchdevkit/node_modules/stitchkit/package.json',
      ),
      'utf8',
    ),
  );
  const application = JSON.parse(
    await readFile(
      path.join(consumerRoot, 'node_modules/stitchkit/package.json'),
      'utf8',
    ),
  );
  expect(tooling.version).toBe(toolStitchkit);
  expect(application.version).toBe(newerStitchkit.version);
  await mixedRuntimeProgram(root, consumerRoot);
}, 240_000);
