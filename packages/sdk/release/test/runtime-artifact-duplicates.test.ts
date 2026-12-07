import { expect, test } from 'bun:test';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { Sha256HexSchema } from '../../src/index.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { buildReleaseArtifact } from '../src/artifact/bundle.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { runPreDeployChecks } from '../src/runner/pre-deploy-check.ts';
import { releaseRunnerProgram } from '../src/runner/release-runner-program.ts';
import {
  buildRuntimeProgram,
  RUNTIME_OUTPUTS,
  readRuntimeOutputs,
  verifyRuntimeProgram,
} from '../src/runtime/artifact.ts';
import { hostedRunnerDigest } from '../src/transports/gate-evidence.ts';
import { mixedStitchkit } from './fixtures/mixed-stitchkit.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

test('a runner and the guardian of one root keep the addons of their own StitchKit, whose bytes differ', async () => {
  const root = await tempRoot('operational-native-owner-');
  /*
   * An application StitchKit whose addons differ from DevKit's own by their bytes. Every StitchKit
   * the release engine accepts (0.127.0 and later, through 0.140.0) ships the same addon bytes, so
   * this runner imports a core module rather than the engine; the engine against an application
   * StitchKit is the next test's subject.
   */
  const mixed = await mixedStitchkit(root, '0.119.0');
  const entrypoint = path.join(mixed.graph, 'runner.ts');
  const sdk = Bun.resolveSync('../../src/command.ts', import.meta.dir);
  const launcherModule = path.join(
    import.meta.dir,
    'fixtures/launcher-stitchkit-module.ts',
  );
  await writeFile(
    entrypoint,
    `import {runFiniteCommand} from ${JSON.stringify(sdk)}; import {createManagedFileBoundary,writeFileAtomic} from 'stitchkit/files'; import providerMetadata from 'stitchkit/package.json'; import {launcherBoundaryFactory} from ${JSON.stringify(launcherModule)}; await writeFileAtomic(process.cwd()+'/native-probe','operational native owner',{replace:true}); console.log(typeof runFiniteCommand, createManagedFileBoundary === launcherBoundaryFactory(), providerMetadata.version);`,
  );
  const artifactRoot = path.join(root, 'artifact');
  const config = defineReleaseDeployConfig({
    project: portableProject,
    projectRoot: mixed.graph,
    artifactRoot,
    runnerEntrypoint: entrypoint,
  });
  await runPreDeployChecks(config, () => {});
  await buildReleaseArtifact(config, 'b'.repeat(40));
  /* Each program carries the published addons of the StitchKit it is packaged by, by name and bytes. */
  const published = async (manifest: string) =>
    z
      .object({ assets: z.record(z.string(), z.object({ sha256: Sha256HexSchema })) })
      .parse(JSON.parse(await readFile(manifest, 'utf8'))).assets;
  const companions = async (entry: string) =>
    Object.fromEntries(
      (await verifyRuntimeProgram({ root: artifactRoot, entry }))
        .filter((row) => row.file.endsWith('.node'))
        .map((row) => [/darwin-(arm64|x64)-/.exec(row.file)?.[1], row]),
    );
  const runner = await companions('release-runner.js');
  const guardian = await companions('release-launcher-guardian.js');
  const runnerAssets = await published(
    path.join(mixed.graph, 'node_modules/stitchkit/native-assets.json'),
  );
  const guardianAssets = await published(
    path.join(
      path.dirname(Bun.resolveSync('stitchkit/package.json', import.meta.dir)),
      'native-assets.json',
    ),
  );
  expect(runnerAssets.arm64?.sha256).not.toBe(guardianAssets.arm64?.sha256);
  for (const architecture of ['arm64', 'x64']) {
    expect(runner[architecture]?.digest).toBe(runnerAssets[architecture]?.sha256);
    expect(guardian[architecture]?.digest).toBe(guardianAssets[architecture]?.sha256);
    const loads = async (entry: string, file: string | undefined) =>
      expect(await readFile(path.join(artifactRoot, entry), 'utf8')).toContain(
        path.posix.basename(file ?? '-'),
      );
    await loads('release-runner.js', runner[architecture]?.file);
    await loads('release-launcher-guardian.js', guardian[architecture]?.file);
  }
  expect(runner.arm64?.file).not.toBe(guardian.arm64?.file);
  /* A hosted gate attests the bytes that ship: the same compilation, Darwin packaging included. */
  const shipped = (await readRuntimeOutputs(artifactRoot)).find(
    (row) => row.entry === 'release-runner.js' && row.file === 'release-runner.js',
  );
  expect(await hostedRunnerDigest(releaseRunnerProgram(config))).toBe(
    shipped?.digest ?? '-',
  );
  /* A rebuild writes the same inventory, and a replaced addon fails verification. */
  const inventory = await readRuntimeOutputs(artifactRoot);
  await buildReleaseArtifact(config, 'b'.repeat(40));
  expect(await readRuntimeOutputs(artifactRoot)).toEqual(inventory);
  const replaced = path.join(artifactRoot, guardian.arm64?.file ?? '-');
  const original = await readFile(replaced);
  await writeFile(
    replaced,
    await readFile(path.join(artifactRoot, runner.arm64?.file ?? '-')),
  );
  await expect(
    verifyRuntimeProgram({ root: artifactRoot, entry: 'release-launcher-guardian.js' }),
  ).rejects.toThrow('Runtime output integrity refused');
  await writeFile(replaced, original);
  const hidden = `${mixed.graph}.hidden`;
  await rename(mixed.graph, hidden);
  try {
    const result = await requireProcess(
      ['bun', '--no-install', path.join(artifactRoot, 'release-runner.js')],
      artifactRoot,
    );
    expect(result.trim()).toBe('function true 0.119.0');
    expect(await readFile(path.join(artifactRoot, 'native-probe'), 'utf8')).toBe(
      'operational native owner',
    );
  } finally {
    await rename(hidden, mixed.graph);
  }
  const foreign = Bun.resolveSync('previous-stitchkit/files', mixed.graph);
  await writeFile(entrypoint, `import ${JSON.stringify(foreign)};\nexport {};`);
  const refusedRoot = path.join(root, 'foreign');
  const refusal = await buildRuntimeProgram({
    entrypoint,
    root: refusedRoot,
    entry: 'foreign.js',
  }).catch((error: unknown) => error);
  const reasons = refusal instanceof AggregateError ? refusal.errors.map(String) : [];
  expect(reasons.join('\n')).toContain('the entry imports another installation');
  expect(await Bun.file(path.join(refusedRoot, 'foreign.js')).exists()).toBe(false);
}, 90_000);

test.each(['0.140.0', '0.138.1'])(
  'release engine bundles against the entrypoint StitchKit %s when it supplies required subpaths',
  async (version) => {
    const root = await tempRoot('release-wire-provider-');
    const { graph } = await mixedStitchkit(root, version);
    const entrypoint = path.join(graph, 'runner.ts');
    const sdk = Bun.resolveSync('../src', import.meta.dir);
    await writeFile(
      entrypoint,
      `import {runReleaseProjectCommand} from ${JSON.stringify(sdk)}; import metadata from 'stitchkit/package.json'; console.log(typeof runReleaseProjectCommand, metadata.version);`,
    );
    const artifact = path.join(root, 'artifact');
    const entry = 'release-runner.js';
    if (version === '0.138.1') {
      const error = await buildRuntimeProgram({
        entrypoint,
        root: artifact,
        entry,
      }).catch((cause: unknown) => cause);
      const diagnostics = error instanceof AggregateError ? error.errors.map(String) : [];
      /* The bundler names whichever newer StitchKit subpath or export it met first; the refusal names the versions. */
      expect(diagnostics.join('\n')).toMatch(
        /program-stitchkit-import-unavailable: stitchkit\/service-host\/macos|replaceAppBundle|swapDirectoriesDarwin/,
      );
      expect(error instanceof Error ? error.message : '').toMatch(
        /^runtime-program-stitchkit-unsupported: the entry resolves stitchkit 0\.138\.1; stitchdevkit\/release needs stitchkit >=0\.140\.0 <1/,
      );
      expect(await Bun.file(path.join(artifact, entry)).exists()).toBe(false);
      return;
    }
    await buildRuntimeProgram({ entrypoint, root: artifact, entry });
    expect(
      await requireProcess(['bun', '--no-install', path.join(artifact, entry)], artifact),
    ).toBe(`function ${version}`);
  },
  90_000,
);

test('an entry that imports installations other than the plugin’s own is refused, naming both', async () => {
  const root = await tempRoot('mixed-runtime-');
  const mixed = await mixedStitchkit(root);
  /* Outside the graph, so the entrypoint resolves no StitchKit by name and imports both copies by path. */
  const entrypoint = path.join(root, 'entry.ts');
  await writeFile(entrypoint, `${mixed.imports}\nexport const locks=${mixed.locks};`);
  const refusal = await buildRuntimeProgram({
    entrypoint,
    root: path.join(root, 'artifact'),
    entry: 'owner.mjs',
  }).catch((error: unknown) => error);
  const reasons = refusal instanceof AggregateError ? refusal.errors.map(String) : [];
  expect(reasons.join('\n')).toContain('met the Darwin loader of stitchkit 0.104');
}, 90000);

test('one row per entry and file, and an output that collides is refused without a write', async () => {
  const root = await tempRoot('runtime-rows-');
  const entrypoint = path.join(root, 'entry.ts');
  await writeFile(
    entrypoint,
    `import {observeProcessInstance} from ${JSON.stringify(Bun.resolveSync('stitchkit/process', devkitPackageRoot))};\nexport const probe = await observeProcessInstance(process.pid);`,
  );
  const artifact = path.join(root, 'artifact');
  await buildRuntimeProgram({ entrypoint, root: artifact, entry: 'owner.mjs' });
  const first = await verifyRuntimeProgram({ root: artifact, entry: 'owner.mjs' });
  const companions = first.filter((row) => row.file.endsWith('.node'));
  expect(companions).toHaveLength(2);
  await buildRuntimeProgram({ entrypoint, root: artifact, entry: 'second.mjs' });
  const rows = await readRuntimeOutputs(artifact);
  expect(rows).toHaveLength(first.length * 2);
  for (const entry of ['owner.mjs', 'second.mjs'])
    expect(
      (await verifyRuntimeProgram({ root: artifact, entry })).filter((row) =>
        row.file.endsWith('.node'),
      ),
    ).toHaveLength(2);
  const inventory = await readFile(path.join(artifact, RUNTIME_OUTPUTS), 'utf8');
  await writeFile(
    path.join(artifact, RUNTIME_OUTPUTS),
    `${inventory}${inventory.split('\n')[0]}\n`,
  );
  await expect(
    buildRuntimeProgram({ entrypoint, root: artifact, entry: 'third.mjs' }),
  ).rejects.toThrow('inventory collision');
  await writeFile(path.join(artifact, RUNTIME_OUTPUTS), inventory);
  const shared = rows.find((row) => row.file.endsWith('.node'));
  if (!shared) throw new Error('Shared native asset missing');
  await writeFile(path.join(artifact, shared.file), 'different bytes');
  await expect(
    buildRuntimeProgram({ entrypoint, root: artifact, entry: 'third.mjs' }),
  ).rejects.toThrow('collision refused');
  expect(await readFile(path.join(artifact, RUNTIME_OUTPUTS), 'utf8')).toBe(inventory);

  const linked = path.join(root, 'linked-output');
  const outside = path.join(root, 'outside');
  await mkdir(linked);
  await mkdir(outside);
  await symlink(outside, path.join(linked, 'runtime-assets'));
  await expect(
    buildRuntimeProgram({ entrypoint, root: linked, entry: 'owner.mjs' }),
  ).rejects.toThrow('directory refused');
  for (const row of companions)
    expect(await Bun.file(path.join(outside, path.basename(row.file))).exists()).toBe(
      false,
    );
  const alias = path.join(root, 'alias');
  await symlink(outside, alias);
  await expect(
    buildRuntimeProgram({ entrypoint, root: alias, entry: 'owner.mjs' }),
  ).rejects.toThrow('root refused');
}, 90000);

test('a program whose own StitchKit cannot package is refused by version, not built with another copy’s plugin', async () => {
  const root = await tempRoot('old-stitchkit-runtime-');
  const mixed = await mixedStitchkit(root);
  /* Inside the graph, the entrypoint resolves `stitchkit` 0.104.1, whose packaging takes other options. */
  const entrypoint = path.join(mixed.graph, 'entry.ts');
  await writeFile(entrypoint, `import 'stitchkit/files';\nexport {};`);
  await expect(
    buildRuntimeProgram({
      entrypoint,
      root: path.join(root, 'artifact'),
      entry: 'owner.mjs',
    }),
  ).rejects.toThrow('runtime-program-native-packaging-unavailable: StitchKit 0.104.1');
});
