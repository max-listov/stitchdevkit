import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { assertReleaseConfigurationCommitted } from '../src/release/configuration-commit.ts';
import {
  boundReleaseRunnerProgram,
  type ReleaseRunnerSource,
} from '../src/runner/release-runner-program.ts';
import { runGate } from '../src/runner/runner-gate.ts';
import { hostedRunnerDigest } from '../src/transports/gate-evidence.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');

/*
 * A runner generated from the declaration stands where a runner file would. A commit that still
 * holds that file is released, from a clean checkout of itself, through the file: a deploy of the
 * working tree that only deleted it would ship a runner the commit does not name.
 */
test('a commit that still holds the runner file refuses a deploy of the generated runner, and its removal committed releases', async () => {
  const root = await tempRoot('generated-runner-committed-file-');
  await mkdir(path.join(root, 'scripts/release'), { recursive: true });
  await mkdir(path.join(root, 'node_modules'));
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'), 'dir');
  await writeFile(
    path.join(root, 'scripts/release/declaration.ts'),
    'export const marker = 1;\n',
  );
  await writeFile(
    path.join(root, 'scripts/release/runner.ts'),
    '// the runner of the project\n',
  );
  await writeFile(path.join(root, 'bun.lock'), 'lock\n');
  await writeFile(path.join(root, '.gitignore'), 'node_modules\n');
  await git(root, 'init', '--quiet', '-b', 'main');
  await git(root, 'config', 'user.email', 'release@example.invalid');
  await git(root, 'config', 'user.name', 'Release');
  await git(root, 'add', '--all');
  await git(root, 'commit', '--quiet', '-m', 'with its runner file');
  await rm(path.join(root, 'scripts/release/runner.ts'));
  const runner: ReleaseRunnerSource = {
    project: { candidate: { ttlSeconds: 60, identityFiles: ['bun.lock'] } },
    projectRoot: root,
    runnerEntrypoint: path.join(root, 'scripts/release/runner.ts'),
    generatedRunner: {
      declaration: path.join(root, 'scripts/release/declaration.ts'),
      program: CLI,
    },
  };
  const held = await git(root, 'rev-parse', 'HEAD');
  await expect(assertReleaseConfigurationCommitted({ runner })).rejects.toThrow(
    `release-runner-file-committed: ${held} holds scripts/release/runner.ts`,
  );
  await expect(
    assertReleaseConfigurationCommitted({ runner, sha: held }),
  ).rejects.toThrow('release-runner-file-committed');
  /* The positive control: the removal committed, the same tree releases the generated runner. */
  await git(root, 'add', '--all');
  await git(root, 'commit', '--quiet', '-m', 'the declaration alone');
  const sha = await git(root, 'rev-parse', 'HEAD');
  expect(
    (await assertReleaseConfigurationCommitted({ runner, sha })).runnerSha256,
  ).toMatch(/^[0-9a-f]{64}$/u);
}, 300_000);

/*
 * `gate --evidence-out` on a hosted runner attests the runner the transport publishes. Run by
 * `devkit-release`, that is the runner generated from the declaration: not the bin, not the
 * test or program that happened to start it (`process.argv[1]`).
 */
test('a hosted gate of a generated runner attests the bytes the deploy compares with its commit', async () => {
  const fixture = await createLoopbackDeployFixture({ sourceGate: true });
  const root = fixture.projectRoot;
  await writeFile(
    path.join(root, 'scripts/declaration.ts'),
    'export const marker = 1;\n',
  );
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'), 'dir');
  await git(root, 'add', 'scripts/declaration.ts');
  await git(
    root,
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'user.name=fixture',
    'commit',
    '--quiet',
    '-m',
    'declaration',
  );
  const generated = {
    runnerEntrypoint: path.join(root, 'scripts/generated-runner.ts'),
    generatedRunner: {
      declaration: path.join(root, 'scripts/declaration.ts'),
      program: CLI,
    },
  };
  const outputPath = path.join(
    await tempRoot('generated-runner-gate-'),
    'gate-evidence.json',
  );
  await runGate({
    project: fixture.config.project,
    projectRoot: root,
    args: ['gate', '--evidence-out', outputPath],
    capabilities: {
      runner: generated,
      environment: {
        GITHUB_RUN_ID: '424242',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_REPOSITORY: 'example/consumer',
        GITHUB_WORKFLOW_REF:
          'example/consumer/.github/workflows/deploy.yml@refs/heads/main',
      },
    },
  });
  const evidence = z
    .object({ runnerSha256: z.string() })
    .loose()
    .parse(JSON.parse(await readFile(outputPath, 'utf8')));
  const source = { project: fixture.config.project, projectRoot: root, ...generated };
  const sha = await git(root, 'rev-parse', 'HEAD');
  const committed = await assertReleaseConfigurationCommitted({ runner: source, sha });
  expect(evidence.runnerSha256).toBe(committed.runnerSha256 ?? '-');
  /* The negative controls: neither the program that ran the gate nor the runner file is attested. */
  expect(evidence.runnerSha256).not.toBe(
    await hostedRunnerDigest(
      await boundReleaseRunnerProgram({
        ...source,
        runnerEntrypoint: CLI,
        generatedRunner: undefined,
      }),
    ),
  );
  expect(evidence.runnerSha256).not.toBe(
    await hostedRunnerDigest(
      await boundReleaseRunnerProgram({
        ...source,
        runnerEntrypoint: fixture.config.runnerEntrypoint,
        generatedRunner: undefined,
      }),
    ),
  );
}, 300_000);
