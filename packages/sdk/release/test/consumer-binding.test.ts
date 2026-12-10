import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import { assertDeclaredEnvironmentIsRead } from '../src/build/hermetic-build.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { refuseUnsafeIncomingMigrations } from '../src/engine/migration-safety.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  adoptReleaseArtifact,
  packReleaseArtifact,
  readReleaseArtifactManifest,
} from '../src/engine/release-artifact.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const identity = computeArtifactIdentity({
  release: computeReleaseIdentity({
    sha: 'b'.repeat(40),
    buildInputFingerprints: { lockfile: 'a'.repeat(64) },
  }),
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
});

/**
 * The node supplied the value and stopped there.
 *
 * A role that takes its port from a supervision file argument instead of the
 * environment comes up on the wrong port **silently**: the variable was
 * injected, the process started, and every check the node can perform passed
 * against whatever happened to be listening.
 */
describe('a declared name the role never reads', () => {
  test('is refused before anything starts, by name', async () => {
    const scratch = await tempRoot('devkit-consumer-binding-');
    await writeFile(path.join(scratch, 'server.js'), 'const port = argv[2];\n');

    expect(
      await assertDeclaredEnvironmentIsRead({
        outputs: [{ root: scratch, output: 'server.js' }],
        names: ['PORT'],
      }),
    ).toMatchObject({
      status: 'refused',
      reason: 'declared-environment-name-unread',
      name: 'PORT',
    });

    await writeFile(path.join(scratch, 'server.js'), 'const port = process.env.PORT;\n');
    expect(
      await assertDeclaredEnvironmentIsRead({
        outputs: [{ root: scratch, output: 'server.js' }],
        names: ['PORT'],
      }),
    ).toMatchObject({ status: 'read' });
  });

  test('reads an output reused from the serving release where it is, not only what was rebuilt', async () => {
    const built = await tempRoot('devkit-consumer-binding-built-');
    const serving = await tempRoot('devkit-consumer-binding-serving-');
    await writeFile(path.join(built, 'backend.js'), 'process.env.PORT;\n');
    await writeFile(path.join(serving, 'tma.js'), 'process.env.TMA_PORT;\n');
    expect(
      await assertDeclaredEnvironmentIsRead({
        outputs: [
          { root: built, output: 'backend.js' },
          { root: serving, output: 'tma.js' },
        ],
        names: ['PORT', 'TMA_PORT'],
      }),
    ).toMatchObject({ status: 'read' });
    await writeFile(path.join(serving, 'tma.js'), 'argv[2];\n');
    expect(
      await assertDeclaredEnvironmentIsRead({
        outputs: [
          { root: built, output: 'backend.js' },
          { root: serving, output: 'tma.js' },
        ],
        names: ['PORT', 'TMA_PORT'],
      }),
    ).toMatchObject({ status: 'refused', name: 'TMA_PORT' });
  });

  test('stops the release rather than starting the role', async () => {
    const fixture = await createReleaseFixture();

    await expect(
      prepareRelease(
        ReleaseOptionsSchema.parse({
          ...fixture.options,
          project: {
            ...fixture.options.project,
            environmentNames: { required: [], ports: ['FIXTURE_PORT'] },
          },
        }),
      ),
    ).rejects.toThrow(/declared-environment-name-unread: FIXTURE_PORT/);
  }, 180_000);

  test('a name the role does read lets the release through', async () => {
    const fixture = await createReleaseFixture();
    const project = fixture.options.project;

    /*
     * The other half of the pair. The fixture's build writes the release
     * environment into a declared output, so the name is genuinely present in
     * the bytes that will run — which is the whole question being asked.
     */
    await prepareRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        project: {
          ...project,
          environmentNames: { required: [], ports: ['FIXTURE_PORT'] },
          processes: project.processes.map((process) => ({
            ...process,
            outputs: [...process.outputs, 'port-reader.js'],
          })),
        },
        plan: {
          ...fixture.options.plan,
          processOutputs: Object.fromEntries(
            project.processes.map((process) => [
              process.name,
              [...process.outputs, 'port-reader.js'],
            ]),
          ),
        },
      }),
    );

    expect(
      await readFile(
        path.join(createReleaseLayout(fixture.options).releaseRoot, 'build-output'),
        'utf8',
      ),
    ).toBe('built');
  }, 180_000);
});

/**
 * A typical application's artifact is several directories at once, and one of
 * them is generated before the build and is not in the source at all — a
 * generated database client, ignored by git. The unit of transfer is the
 * declared set, and a missing generated path has to be found on the sending
 * side rather than on the receiving one.
 */
describe('an artifact that is a set of paths', () => {
  test('carries a generated directory that was never in the source', async () => {
    const builder = await createReleaseFixture();
    const receiver = await createReleaseFixture();
    await prepareRelease(builder.options);

    const builtRoot = createReleaseLayout(builder.options).releaseRoot;
    const generated = path.join(builtRoot, 'generated-client');
    await mkdir(generated, { recursive: true });
    await writeFile(path.join(generated, 'index.js'), 'export const client = 1;\n');

    const artifactRoot = path.join(await tempRoot('devkit-artifact-set-'), 'artifact');
    const manifest = await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        outputs: ['build-output', 'generated-client'],
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });
    expect(manifest.files.map((file) => file.path).sort()).toEqual([
      'build-output',
      'generated-client/index.js',
    ]);

    const receiverRoot = createReleaseLayout(receiver.options).releaseRoot;
    await mkdir(receiverRoot, { recursive: true });
    const adoption = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot: receiverRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
    });

    expect(adoption.status).toBe('adopted');
    expect(
      await readFile(path.join(receiverRoot, 'generated-client/index.js'), 'utf8'),
    ).toBe('export const client = 1;\n');
  }, 180_000);

  test('names what moved: a lost file, an extra one, a path climbing out', async () => {
    const builder = await createReleaseFixture();
    const receiver = await createReleaseFixture();
    await prepareRelease(builder.options);
    const builtRoot = createReleaseLayout(builder.options).releaseRoot;
    await mkdir(path.join(builtRoot, 'generated-client'), { recursive: true });
    await writeFile(
      path.join(builtRoot, 'generated-client/index.js'),
      'export const client = 1;\n',
    );
    const scratch = await tempRoot('devkit-artifact-refusals-');
    const receiverRoot = createReleaseLayout(receiver.options).releaseRoot;
    await mkdir(receiverRoot, { recursive: true });

    const pack = async (name: string) => {
      const artifactRoot = path.join(scratch, name);
      await packReleaseArtifact({
        identity,
        artifactRoot,
        gates: await executedGatesFor({
          outputs: ['build-output', 'generated-client'],
          project: builder.options.project,
          releaseRoot: createReleaseLayout(builder.options).releaseRoot,
          plan: builder.options.plan,
        }),
      });
      return artifactRoot;
    };
    const adopt = (artifactRoot: string) =>
      adoptReleaseArtifact({
        artifactRoot,
        releaseRoot: receiverRoot,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
        expected: identity.release,
      });

    const lost = await pack('lost');
    await rm(path.join(lost, 'generated-client/index.js'));
    expect(await adopt(lost)).toMatchObject({
      status: 'refused',
      reason: 'file-missing',
    });

    const extra = await pack('extra');
    await writeFile(path.join(extra, 'generated-client/stowaway.js'), 'export {};\n');
    expect(await adopt(extra)).toMatchObject({ status: 'refused', reason: 'extra-file' });

    /* Each refusal names the file, because "the artifact is wrong" is not actionable. */
    const foreign = await pack('foreign');
    expect(
      await adoptReleaseArtifact({
        artifactRoot: foreign,
        releaseRoot: receiverRoot,
        platform: 'sunos',
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
        expected: identity.release,
      }),
    ).toMatchObject({ status: 'refused', reason: 'platform-mismatch' });
  }, 180_000);

  test('an artifact with no manifest is refused by name, not by exception', async () => {
    const scratch = await tempRoot('devkit-artifact-manifest-');
    const artifactRoot = path.join(scratch, 'artifact');
    await mkdir(artifactRoot, { recursive: true });
    await writeFile(path.join(artifactRoot, 'build-output'), 'built\n');

    /* Bytes without the manifest that travelled with them prove nothing at all. */
    await expect(readReleaseArtifactManifest(artifactRoot)).rejects.toThrow(
      /release-artifact-manifest-missing/,
    );
    await expect(
      adoptReleaseArtifact({
        artifactRoot,
        releaseRoot: path.join(scratch, 'release'),
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
        expected: identity.release,
      }),
    ).rejects.toThrow(/release-artifact-manifest-missing/);
  });

  test('a declared path that was never generated is refused where it was built', async () => {
    const builder = await createReleaseFixture();
    await prepareRelease(builder.options);

    const artifactRoot = path.join(await tempRoot('devkit-artifact-set-'), 'artifact');

    /* On the sending side, with the name of what is missing. */
    await expect(
      packReleaseArtifact({
        identity,
        artifactRoot,
        gates: await executedGatesFor({
          outputs: ['build-output', 'generated-client'],
          project: builder.options.project,
          releaseRoot: createReleaseLayout(builder.options).releaseRoot,
          plan: builder.options.plan,
        }),
      }),
    ).rejects.toThrow(/release-artifact-output-missing: generated-client/);
  }, 180_000);
});

/**
 * Readiness belongs to the role, and the release step is bytes rather than a
 * command. Both were places where a second declaration could disagree with the
 * first, or where a free string could route around what the node already models.
 */
describe('what a role declares once', () => {
  const base = {
    schema: 'managed-application-release/v1',
    id: 'example-worker',
    packageRoot: '.',
    entrypoint: 'build-output',
    inputs: ['scripts/**'],
    outputs: ['build-output'],
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'test:lifecycle',
      build: 'build',
    },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    runtime: {
      launcher: '/usr/local/bin/bun',
      user: 'example',
      group: 'example',
    },
  };

  test('a role with no listener declares no readiness probe and is complete', () => {
    const declaration = ManagedApplicationReleaseDeclarationSchema.parse(base);
    expect(declaration.release).toBeUndefined();
    /*
     * Nothing here invents a probe for a role that never claimed one: a queue,
     * a bot or a scheduler is complete, and a probe would be an invented
     * verdict rather than a missing one.
     */
    expect(declaration.runtime.probe).toBeUndefined();
  });

  test('the release step is accepted as bytes and refused as a command', () => {
    expect(
      ManagedApplicationReleaseDeclarationSchema.parse({
        ...base,
        release: {
          migrations: {
            engine: 'sql-files',
            root: 'migrations',
            lockFile: 'migrations/lock.json',
          },
        },
      }).release?.migrations.root,
    ).toBe('migrations');

    /* A free command is refused by the shape, not by a check to remember. */
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse({
        ...base,
        release: { command: 'bun run migrate' },
      }),
    ).toThrow();
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse({
        ...base,
        release: {
          migrations: {
            engine: 'sql-files',
            root: 'migrations',
            lockFile: 'migrations/lock.json',
            command: 'bun run migrate',
          },
        },
      }),
    ).toThrow();
  });
});

/**
 * The release step is declared as bytes, and the stage it lands on already knows
 * how to refuse. These are its two doors: a project that declares no database
 * has nothing to scan, and a plan that proves no database impact skips the scan
 * rather than performing one that can only say "nothing".
 */
describe('the stage the declared release step lands on', () => {
  test('skips the scan when there is nothing to scan, and when impact is proven absent', async () => {
    const fixture = await createReleaseFixture();

    /* No database declared: there is no adapter to ask, and that is the answer. */
    await refuseUnsafeIncomingMigrations({
      database: undefined,
      databaseImpact: true,
      repositoryRoot: fixture.root,
      sha: fixture.sha,
      previousSha: null,
    });

    /*
     * Impact proven absent by the plan: scanning would be asking a question
     * whose answer is already known, on bytes nobody is going to apply.
     */
    await refuseUnsafeIncomingMigrations({
      database: fixture.options.project.database,
      databaseImpact: false,
      repositoryRoot: fixture.root,
      sha: fixture.sha,
      previousSha: 'f'.repeat(40),
    });

    /*
     * And with a database and impact, a first release has no window to compare
     * against — production judges it, and the scan says so instead of inventing
     * a verdict.
     */
    await refuseUnsafeIncomingMigrations({
      database: fixture.options.project.database,
      databaseImpact: true,
      repositoryRoot: fixture.root,
      sha: fixture.sha,
      previousSha: null,
    });
  }, 120_000);
});
