import { expect } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { loadSelf } from '../../src/accountability/inspect.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { withCompilerSlot } from '../../src/compiler-admission.ts';
import { compilerThreadArguments } from '../../src/compiler-threads.ts';
import { inspectConsumerSdkDependencies } from '../../src/consumer-sdk-dependencies.ts';
import {
  type ConsumerInstallDeclaration,
  createConsumerInstallPlan,
} from '../../src/consumer-update/install.ts';
import { createConsumerUpdatePlan } from '../../src/consumer-update/plan.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import {
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
} from '../../src/package-identity.ts';
import { buildOnceUnderHold, publishByRename } from '../../src/process-hold.ts';
import { settleTogether } from '../../src/settle-together.ts';
import { applyPlanUnderTest } from './apply-plan.ts';
import { mixedRuntimeProgram } from './mixed-runtime-program.ts';
import { archivedQualifiedSuite } from './qualified-suite.ts';
import {
  assertInstalledQualityConsumer,
  prepareQualityConsumer,
} from './quality-consumer-contract.ts';
import { createTestOrigin, publishSuite } from './signed-origin.ts';

const STITCHKIT_PATCH_HOLD_LIMIT_MS = 120_000;

export async function packNextPatchStitchkit(
  root: string,
  installedVersion: string,
): Promise<{ version: string; archivePath: string }> {
  const parts = installedVersion.split('.');
  const nextVersion = `${parts[0]}.${parts[1]}.${Number(parts[2] ?? 0) + 1}`;
  const installedRoot = path.dirname(
    Bun.resolveSync('stitchkit/package.json', import.meta.dir),
  );
  const manifestDigest = sha256Hex(
    await readFile(path.join(installedRoot, 'package.json')),
  );
  const digest = createHash('sha256')
    .update(
      [
        'stitchkit-patch',
        installedVersion,
        nextVersion,
        manifestDigest,
        Bun.version,
      ].join('\0'),
    )
    .digest('hex')
    .slice(0, 16);
  const shared = path.join(
    os.tmpdir(),
    `devkit-stitchkit-patch-${process.getuid?.() ?? 'shared'}`,
    digest,
  );
  const archiveName = `stitchkit-${nextVersion}.tgz`;
  const cachedArchive = path.join(shared, archiveName);
  await buildOnceUnderHold({
    hold: `${shared}.hold`,
    reuse: async () =>
      // tolerates: a cached archive that is not published yet; false builds it once.
      (await stat(cachedArchive).catch(() => null)) !== null,
    build: async () => {
      const preparing = `${shared}.preparing-${process.pid}-${randomUUID()}`;
      const staging = path.join(preparing, 'src');
      try {
        await mkdir(preparing, { recursive: true });
        await cp(installedRoot, staging, {
          recursive: true,
          filter: (entry) => path.basename(entry) !== 'node_modules',
        });
        const manifestPath = path.join(staging, 'package.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        manifest.version = nextVersion;
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
        const packed = (
          await requireProcess(
            [
              'bun',
              'pm',
              'pack',
              '--destination',
              preparing,
              '--ignore-scripts',
              '--quiet',
            ],
            staging,
          )
        ).trim();
        const packedPath = path.isAbsolute(packed)
          ? packed
          : path.join(preparing, packed);
        const expectedPath = path.join(preparing, archiveName);
        if (packedPath !== expectedPath) await rename(packedPath, expectedPath);
        await rm(staging, { recursive: true, force: true });
        await publishByRename(preparing, shared);
      } finally {
        await rm(preparing, { recursive: true, force: true });
      }
    },
    holdLimitMs: STITCHKIT_PATCH_HOLD_LIMIT_MS,
    expired: (holder) =>
      new Error(
        `stitchkit-patch-hold-expired: ${shared}.hold is held by ${holder ?? 'a process that named no pid'} and ${shared} was never published`,
      ),
  });
  const destination = path.join(root, 'newer-stitchkit-pack');
  await mkdir(destination, { recursive: true });
  const archivePath = path.join(destination, archiveName);
  await copyFile(cachedArchive, archivePath);
  return { version: nextVersion, archivePath };
}

export async function verifyMixedRootIsolatedUpdate(
  root: string,
  suiteRoot: string,
  linker: 'hoisted' | 'isolated',
): Promise<void> {
  const consumerRoot = path.join(root, 'consumer');
  const [qualified, origin] = await Promise.all([
    archivedQualifiedSuite(suiteRoot),
    createTestOrigin(),
    (async () => {
      await Promise.all([
        mkdir(path.join(consumerRoot, '.devkit'), { recursive: true }),
        mkdir(path.join(consumerRoot, 'scripts/release'), { recursive: true }),
      ]);
      const application = {
        name: 'mixed-root-app',
        type: 'module',
        private: true,
        // The application chooses its own versions by declaring them, never by overriding the tool's.
        dependencies: { stitchkit: '0.108.1', zod: '4.6.7', ky: '1.10.0' },
        devDependencies: {
          typescript: '7.0.2',
          '@types/bun': '1.4.3',
          '@biomejs/biome': '2.6.2',
        },
      };
      await Promise.all([
        ...[consumerRoot, path.join(consumerRoot, 'scripts/release')].map((boundary) =>
          writeFile(
            path.join(boundary, 'bunfig.toml'),
            `[install]\nlinker="${linker}"\n`,
          ),
        ),
        writeFile(path.join(consumerRoot, 'package.json'), JSON.stringify(application)),
        writeFile(
          path.join(consumerRoot, 'scripts/release/package.json'),
          JSON.stringify({
            name: 'standalone-release-tool',
            type: 'module',
            private: true,
          }),
        ),
        writeFile(
          path.join(consumerRoot, '.devkit/gate.json'),
          JSON.stringify({ schemaVersion: 1, commands: ['bun --version'] }),
        ),
        prepareQualityConsumer(consumerRoot),
        requireProcess(['git', 'init', '-q'], consumerRoot),
      ]);
    })(),
  ]);
  await publishSuite(origin, qualified.manifestPath);
  const applicationPackages: DevKitPackageName[] = ['stitchdevkit'];
  const declaration: ConsumerInstallDeclaration = {
    schemaVersion: 1,
    packages: [
      {
        name: DEVKIT_PACKAGE_NAME,
        packageFile: 'scripts/release/package.json',
        section: 'devDependencies',
      },
      ...applicationPackages.map<ConsumerInstallDeclaration['packages'][number]>(
        (name) => ({
          name,
          packageFile: 'package.json',
          section: 'devDependencies',
        }),
      ),
    ],
  };
  const input = {
    consumerRoot,
    suiteManifestPath: qualified.manifestPath,
    declaration,
    binding: origin.binding,
  };
  const biomeBefore = await readFile(path.join(consumerRoot, 'biome.json'), 'utf8');
  const sharedFile = path.join(consumerRoot, 'config/biome-shared.jsonc');
  const sharedBefore = await readFile(sharedFile, 'utf8');
  const install = await createConsumerInstallPlan(input);
  expect(await readFile(path.join(consumerRoot, 'biome.json'), 'utf8')).toBe(biomeBefore);
  expect([...install.installRoots].sort()).toEqual(
    [consumerRoot, path.join(consumerRoot, 'scripts/release')].sort(),
  );
  expect((await applyPlanUnderTest(install)).mode).toBe('applied');
  await assertInstalledQualityConsumer(consumerRoot);
  const inspect = async () =>
    inspectConsumerSdkDependencies(
      await loadSelf(consumerRoot, { publicKeyPem: origin.publicKeyPem }),
    );
  expect(await inspect()).toMatchObject({ status: 'passed', blocking: false });
  const untouched = [path.join(consumerRoot, '.devkit/gate.json')];
  const before = await Promise.all(untouched.map((file) => fileSha256(file)));
  await writeFile(path.join(consumerRoot, 'biome.json'), biomeBefore);
  await writeFile(sharedFile, sharedBefore);
  const repeated = await createConsumerUpdatePlan(input);
  expect(await readFile(path.join(consumerRoot, 'biome.json'), 'utf8')).toBe(biomeBefore);
  expect((await applyPlanUnderTest(repeated)).mode).toBe('applied');
  const probeBoundaries = [consumerRoot, path.join(consumerRoot, 'scripts/release')];
  await Promise.all(
    probeBoundaries.map((boundary) =>
      writeFile(
        path.join(boundary, 'probe.ts'),
        `
import assert from 'node:assert/strict';
import {runFiniteCommand} from 'stitchdevkit';
import {defineManagedApplicationRelease} from 'stitchdevkit/release';
assert.equal(typeof runFiniteCommand,'function'); assert.equal(typeof defineManagedApplicationRelease,'function');
console.log('standalone tool dependency graph verified');
`,
      ),
    ),
  );
  const [repeatedInspection, afterUntouched, manifestText] = await Promise.all([
    inspect(),
    Promise.all(untouched.map((file) => fileSha256(file))),
    readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
    ...probeBoundaries.map((boundary) =>
      requireProcess(['bun', '--no-install', 'probe.ts'], boundary),
    ),
  ]);
  expect(repeatedInspection).toMatchObject({ status: 'passed', blocking: false });
  expect(afterUntouched).toEqual(before);
  expect(JSON.parse(manifestText).dependencies.stitchkit).toBe('0.108.1');
  await mixedRuntimeProgram(root, consumerRoot);
  // Restore the previous policy files to exercise the controlled-file rollback of the update.
  const biomeFile = path.join(consumerRoot, 'biome.json');
  const biomeCurrent = await readFile(biomeFile, 'utf8');
  const sharedCurrent = await readFile(sharedFile, 'utf8');
  await writeFile(biomeFile, biomeBefore);
  await writeFile(sharedFile, sharedBefore);
  const update = await createConsumerUpdatePlan(input);
  const toolsFile = path.join(consumerRoot, 'scripts/release/package.json');
  const tools = JSON.parse(update.packageContents[toolsFile] ?? 'null');
  tools.scripts = { postinstall: 'exit 7' };
  const rollbackFiles = [
    toolsFile,
    biomeFile,
    sharedFile,
    path.join(consumerRoot, 'package.json'),
    path.join(consumerRoot, '.devkit/dependencies.json'),
    ...update.installRoots.map((boundary) => path.join(boundary, 'bun.lock')),
  ];
  const rollbackBefore = await Promise.all(rollbackFiles.map((file) => fileSha256(file)));
  await expect(
    applyPlanUnderTest({
      ...update,
      packageContents: {
        ...update.packageContents,
        [toolsFile]: JSON.stringify(tools),
      },
    }),
  ).rejects.toThrow('exit 7');
  expect(await Promise.all(rollbackFiles.map((file) => fileSha256(file)))).toEqual(
    rollbackBefore,
  );
  await writeFile(biomeFile, biomeCurrent);
  await writeFile(sharedFile, sharedCurrent);
  const typecheckProjects = await prepareMixedRootTypechecks(consumerRoot);
  const [afterRollbackInspection] = await Promise.all([
    inspect(),
    runMixedRootTypechecks(consumerRoot, typecheckProjects),
  ]);
  expect(afterRollbackInspection).toMatchObject({ status: 'passed', blocking: false });
}

async function prepareMixedRootTypechecks(
  consumerRoot: string,
): Promise<{ checks: string; projects: string[] }> {
  await writeFile(
    path.join(consumerRoot, 'runtime-types.ts'),
    `import './quality-contract.ts';
import {createApplication} from 'stitchkit/application';
import {bindReleasedApplication,createApplicationStatePublisher} from 'stitchdevkit/runtime';
import {defineManagedApplicationRelease} from 'stitchdevkit/release';
import {runFiniteCommand} from 'stitchdevkit';
bindReleasedApplication(createApplication({id:'mixed-program'}),{onError:()=>{}});
createApplicationStatePublisher({application:createApplication({id:'mixed-program'})});
void defineManagedApplicationRelease;void runFiniteCommand;
// @ts-expect-error Missing structural capabilities must remain a compile-time refusal.
bindReleasedApplication({id:'invalid'},{onError:()=>{}});
`,
  );
  /*
   * Every pairing of `lib` and resolution, strict and with `skipLibCheck: false`, each its own
   * compiler process holding one of the run's compiler places. One build of all four projects
   * read the shared declarations once, but kept every project's program: it peaked at 1.97 and
   * 2.34 GiB, where the places are sized for compilers of about 1.4 GiB, and three places held
   * by it and two library emits took a gate run past its memory envelope.
   */
  const checks = path.join(consumerRoot, 'type-checks');
  const projects: string[] = [];
  for (const lib of [['ES2023', 'DOM'], ['ES2023']])
    for (const resolution of ['Bundler', 'NodeNext']) {
      const name = `${lib.join('-')}-${resolution}`.toLowerCase();
      await mkdir(path.join(checks, name), { recursive: true });
      await writeFile(
        path.join(checks, name, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2023',
            module: resolution === 'NodeNext' ? 'NodeNext' : 'ESNext',
            moduleResolution: resolution,
            lib,
            types: ['bun'],
            typeRoots: [path.join(consumerRoot, 'node_modules/@types')],
            strict: true,
            skipLibCheck: false,
            noEmit: true,
          },
          files: [
            path.join(consumerRoot, 'runtime-types.ts'),
            path.join(consumerRoot, 'quality-contract.ts'),
          ],
        }),
      );
      projects.push(name);
    }
  return { checks, projects };
}

async function runMixedRootTypechecks(
  consumerRoot: string,
  prepared: { checks: string; projects: string[] },
): Promise<void> {
  await settleTogether(
    prepared.projects.map((name) =>
      withCompilerSlot(() =>
        requireProcess(
          [
            'bun',
            'node_modules/typescript/bin/tsc',
            '-p',
            path.join(prepared.checks, name),
            ...compilerThreadArguments(),
          ],
          consumerRoot,
        ),
      ),
    ),
  );
}
