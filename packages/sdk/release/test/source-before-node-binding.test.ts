import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { readReleasePassportAtSha } from '../src/engine/declared-placements.ts';
import { resolveNodeBinding } from '../src/engine/node-binding.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { createReleaseFixture, writeFixturePassport } from './project-fixture.ts';

test('an unavailable commit is not an empty placement declaration', async () => {
  const f = await createReleaseFixture();
  await expect(
    readReleasePassportAtSha({
      repositoryRoot: f.repositoryRoot,
      sha: 'f'.repeat(40),
    }),
  ).rejects.toThrow('release-source-commit-unavailable');
});

test('a proven passport without placements intentionally permits allocation', async () => {
  const f = await createReleaseFixture();
  expect(
    (await readReleasePassportAtSha({ repositoryRoot: f.repositoryRoot, sha: f.sha }))
      .placements,
  ).toEqual([]);
  await expect(
    readReleasePassportAtSha({ repositoryRoot: f.root, sha: f.sha }),
  ).rejects.toThrow('release-source-repository-unreadable');
});

const passportFaults: Record<string, string> = {
  missing: 'runtime-manifest-repository-undeclared',
  json: 'not readable JSON',
  identity: 'runtime-manifest-repository-undeclared',
  sites: 'runtime-route-placement-unreadable',
  symlink: 'must be a regular file',
};
for (const [fault, reason] of Object.entries(passportFaults)) {
  test(`prewarm refuses ${fault} passport before any node binding mutation`, async () => {
    const f = await createReleaseFixture();
    const file = path.join(f.publisherRoot, '.passport.json');
    if (fault === 'missing' || fault === 'symlink') await rm(file);
    if (fault === 'symlink') await symlink('elsewhere', file);
    if (fault === 'json') await writeFile(file, 'broken JSON');
    if (fault === 'identity') await writeFile(file, '{}');
    if (fault === 'sites')
      await writeFile(
        file,
        JSON.stringify({
          identity: { repositoryId: 'fixture' },
          domain: { sites: 'broken' },
        }),
      );
    await git(f.publisherRoot, 'add', '.passport.json');
    await git(f.publisherRoot, 'commit', '-m', `invalid ${fault} passport`);
    await git(f.publisherRoot, 'push', 'origin', 'main');
    const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
    const stateRoot = path.join(f.root, 'node-state');
    const options = ReleaseOptionsSchema.parse({
      ...f.options,
      command: 'prewarm',
      sha,
      nodeStateRoot: stateRoot,
      project: {
        ...f.project,
        deployment: { deploymentId: 'primary', environment: 'production' },
      },
    });
    await expect(runRelease(options)).rejects.toThrow(reason);
    expect(existsSync(stateRoot)).toBe(false);
  });
}

test('an unavailable requested commit refuses before node state is written', async () => {
  const f = await createReleaseFixture();
  const stateRoot = path.join(f.root, 'node-state');
  const options = ReleaseOptionsSchema.parse({
    ...f.options,
    command: 'prewarm',
    sha: 'f'.repeat(40),
    nodeStateRoot: stateRoot,
  });
  await expect(runRelease(options)).rejects.toThrow(
    'Requested release commit is unavailable',
  );
  expect(existsSync(stateRoot)).toBe(false);
});

test('a placement whose role cannot receive its port refuses before root assignment', async () => {
  const f = await createReleaseFixture();
  const stateRoot = path.join(f.root, 'node-state');
  await expect(
    resolveNodeBinding({
      project: {
        ...f.project,
        deployment: { deploymentId: 'primary', environment: 'production' },
      },
      placements: [
        {
          domain: 'example.invalid',
          environment: 'production',
          target: 'unknown',
          port: 3066,
        },
      ],
      sha: f.sha,
      nodeStateRoot: stateRoot,
    }),
  ).rejects.toThrow('runtime-placement-unreadable-role');
  expect(existsSync(stateRoot)).toBe(false);
});

test('prewarm fetches a fresh source bundle before any node port is allocated', async () => {
  const f = await createReleaseFixture();
  await writeFixturePassport(f.publisherRoot, [
    {
      domain: 'api.example.invalid',
      environment: 'production',
      target: 'api',
      port: 3066,
    },
  ]);
  await git(f.publisherRoot, 'add', '.passport.json');
  await git(f.publisherRoot, 'commit', '-m', 'declare production placement');
  const sha = await git(f.publisherRoot, 'rev-parse', 'HEAD');
  const bundle = path.join(f.root, 'source.bundle');
  await git(f.publisherRoot, 'bundle', 'create', bundle, 'main');
  await expect(
    git(f.repositoryRoot, 'cat-file', '-e', `${sha}^{commit}`),
  ).rejects.toThrow();
  const processDeclaration = f.project.processes[0];
  if (!processDeclaration) throw new Error('fixture process missing');
  const options = ReleaseOptionsSchema.parse({
    ...f.options,
    command: 'prewarm',
    sha,
    sourceBundle: bundle,
    nodeStateRoot: path.join(f.root, 'node-state'),
    project: {
      ...f.project,
      deployment: { deploymentId: 'primary', environment: 'production' },
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
      environmentNames: { ports: ['API_PORT'], database: [] },
      processes: [{ ...processDeclaration, portEnv: ['API_PORT'] }],
      runtimeManifest: {
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            id: 'api',
            kind: 'pm2',
            processName: processDeclaration.name,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 128, cpuPercent: 50 },
          },
        ],
      },
    },
  });
  await runRelease(options);
  const registry = await readDeploymentReservations(options.nodeStateRoot ?? '');
  expect(
    registry.reservations.map((r) => ({ variable: r.variable, port: r.port })),
  ).toEqual([{ variable: 'API_PORT', port: 3066 }]);
  expect(registry.quarantined).toEqual([]);
  expect(await git(f.repositoryRoot, 'rev-parse', sha)).toBe(sha);
  expect(
    await readFile(path.join(f.runtimeRoot, 'releases', sha, '.passport.json'), 'utf8'),
  ).toBe(await readFile(path.join(f.publisherRoot, '.passport.json'), 'utf8'));
});
