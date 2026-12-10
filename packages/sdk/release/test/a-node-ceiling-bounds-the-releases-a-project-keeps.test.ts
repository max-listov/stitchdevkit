import { describe, expect, spyOn, test } from 'bun:test';
import { readdir, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runPendingReleaseGc } from '../src/engine/gc.ts';
import { ReleaseGcIntentSchema } from '../src/engine/gc-status.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { readNodeGenerationCeiling } from '../src/engine/stages/cleanup/generations.ts';
import { cleanupReleases } from '../src/engine/stages/cleanup.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { NODE_RELEASE_RETENTION_FILE } from '../src/release/capacity-retention-contract.ts';
import { runRelease as runReleaseWithoutPm2 } from './fixtures/release-without-pm2.ts';
import { createReleaseFixture } from './project-fixture.ts';
import { manifestReleaseFixture } from './runtime-manifest-fixture.ts';

const root = temporaryRoots();

const PROFILE = {
  schema: 'host-apps-profile/v1',
  mode: 'systemd',
  nodeId: 'fixture-node',
  environment: 'development',
  stateRoot: '/var/lib/fixture',
};

/** A node profile and, when the node states a ceiling, the file beside it that holds it. */
async function profileFile(ceiling: unknown = undefined): Promise<string> {
  const directory = await root('node-ceiling-');
  const file = path.join(directory, 'profile.json');
  await writeFile(file, JSON.stringify(PROFILE));
  if (ceiling !== undefined)
    await writeFile(
      path.join(directory, 'release-retention.json'),
      JSON.stringify(ceiling),
    );
  return file;
}

const ceilingOf = (maxGenerations: unknown) => ({
  schema: 'release-retention/v1',
  maxGenerations,
});

/** One more commit on the publisher's main, and the sha it has. */
async function publishNext(publisherRoot: string, name: string): Promise<string> {
  await Bun.write(path.join(publisherRoot, `${name}.txt`), `${name}\n`);
  for (const args of [
    ['add', `${name}.txt`],
    ['commit', '-m', name],
    ['push', 'origin', 'main'],
  ]) {
    await runStageCommand({
      command: 'git',
      args,
      cwd: publisherRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

/** A project that keeps four releases, with four of them released one after another. */
async function fourReleases() {
  const fixture = await createReleaseFixture({ retainedReleases: 4 });
  const first = ReleaseOptionsSchema.parse(fixture.options);
  await runRelease(first);
  const shas = [first.sha];
  for (const name of ['second', 'third', 'fourth']) {
    const sha = await publishNext(fixture.publisherRoot, name);
    await runRelease(ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha }));
    shas.push(sha);
  }
  const releases = async () =>
    (await readdir(createReleaseLayout(first).releasesRoot)).sort();
  return { first, shas, releases };
}

/**
 * Three releases of a project that declares `declared`, each recording the one before it as its
 * rollback target in the runtime manifest: the registry names the third as serving and the second
 * as the target a rollback goes to.
 */
async function manifestedReleases(declared: number) {
  const fixture = await manifestReleaseFixture();
  const first = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: { ...fixture.options.project, retainedReleases: declared },
  });
  await runReleaseWithoutPm2(first);
  const shas = [first.sha];
  for (const name of ['second', 'third']) {
    const sha = await publishNext(fixture.publisherRoot, name);
    await runReleaseWithoutPm2(
      ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha }),
    );
    shas.push(sha);
  }
  const releases = async () =>
    (await readdir(createReleaseLayout(first).releasesRoot)).sort();
  return { first, shas, releases };
}

/** What a pass says on the console, line by line. */
async function consoleOf(pass: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    await pass();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

describe('a node ceiling bounds the releases a project keeps', () => {
  test('a full release reaches verified with a ceiling of one already active', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 4 });
    const nodeProfileFile = await profileFile(ceilingOf(1));
    const first = ReleaseOptionsSchema.parse({ ...fixture.options, nodeProfileFile });
    await runRelease(first);
    await writeFile(path.join(fixture.publisherRoot, 'next.txt'), 'next generation\n');
    await git(fixture.publisherRoot, 'add', 'next.txt');
    await git(fixture.publisherRoot, 'commit', '-m', 'next fixture generation');
    await git(fixture.publisherRoot, 'push');
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const options = ReleaseOptionsSchema.parse({ ...first, command: 'auto', sha });
    await runRelease(options);
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      await Bun.file(layout.attemptReportPath).json(),
    );
    expect(attempt.status).toBe('verified');
    expect(attempt.cleanup?.mode).toBe('deferred');
    await runPendingReleaseGc(options);
    expect(await readdir(layout.releasesRoot)).toEqual([sha]);
    expect(path.basename(await readlink(layout.currentLink))).toBe(sha);
    const receipt = ReleaseGcIntentSchema.parse(
      await Bun.file(layout.gcReceiptPath).json(),
    );
    expect(receipt.status).toBe('completed');
    expect(receipt.report?.retention).toMatchObject({
      declaredGenerations: 4,
      nodeCeiling: 1,
      keptGenerations: 1,
      status: 'honoured',
    });
  }, 120_000);
  test('a project that declares four on a node that holds two keeps two, and the report says so', async () => {
    const { first, shas, releases } = await fourReleases();
    const serving = shas.at(-1) ?? '';
    const options = ReleaseOptionsSchema.parse({
      ...first,
      sha: serving,
      nodeProfileFile: await profileFile(ceilingOf(2)),
    });

    const report = await cleanupReleases(options);

    expect(await releases()).toEqual([shas[2] ?? '', serving].sort());
    expect(report.retention).toMatchObject({
      declaredGenerations: 4,
      nodeCeiling: 2,
      keptGenerations: 2,
      status: 'honoured',
    });
    expect(
      report.candidates.filter((candidate) => candidate.outcome === 'removed'),
    ).toHaveLength(2);

    /* What the ceiling keeps is the serving release and the one a rollback goes to. */
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...options,
        command: 'rollback',
        sha: shas[2],
        plan: undefined,
        expectedCurrent: serving,
      }),
    );
    expect(path.basename(await readlink(createReleaseLayout(options).currentLink))).toBe(
      shas[2] ?? '',
    );
  }, 180_000);

  test('the same four releases without a ceiling stay four, the project declaring four', async () => {
    const { first, shas, releases } = await fourReleases();
    const report = await cleanupReleases(
      ReleaseOptionsSchema.parse({
        ...first,
        sha: shas.at(-1) ?? '',
        nodeProfileFile: await profileFile(),
      }),
    );

    expect(await releases()).toEqual([...shas].sort());
    expect(report.retention).toMatchObject({
      declaredGenerations: 4,
      nodeCeiling: null,
      keptGenerations: 4,
      status: 'honoured',
    });
  }, 120_000);

  test('a ceiling of one keeps the serving release alone', async () => {
    const { first, shas, releases } = await fourReleases();
    const serving = shas.at(-1) ?? '';
    await cleanupReleases(
      ReleaseOptionsSchema.parse({
        ...first,
        sha: serving,
        nodeProfileFile: await profileFile(ceilingOf(1)),
      }),
    );

    expect(await releases()).toEqual([serving]);
  }, 120_000);

  test('a ceiling under a rollback target the manifest names keeps it, says it exceeds, and names its holder', async () => {
    const { first, shas, releases } = await manifestedReleases(4);
    const [oldest = '', rollbackTarget = '', serving = ''] = shas;

    let report: Awaited<ReturnType<typeof cleanupReleases>> | undefined;
    const lines = await consoleOf(async () => {
      report = await cleanupReleases(
        ReleaseOptionsSchema.parse({
          ...first,
          sha: serving,
          nodeProfileFile: await profileFile(ceilingOf(1)),
        }),
      );
    });

    /* The ceiling takes the release nothing holds; the target the manifest names stays. */
    expect(await releases()).toEqual([rollbackTarget, serving].sort());
    expect(report?.retention).toMatchObject({
      declaredGenerations: 4,
      nodeCeiling: 1,
      keptGenerations: 2,
      status: 'exceeded',
    });
    expect(report?.retention?.extraGenerations).toEqual([
      {
        sha: rollbackTarget,
        pins: expect.arrayContaining(['rollback-generation']),
        reason: expect.any(String),
      },
    ]);
    expect(lines).toContain(
      `✓ node retention ceiling 1 applied: the project declares 4, keeping 2; taken by the ceiling ${oldest.slice(0, 12)}`,
    );
    expect(lines.find((line) => line.startsWith('! retention exceeded:'))).toStartWith(
      `! retention exceeded: declared 4, node ceiling 1, keeping 2 — ${rollbackTarget.slice(0, 12)} (rollback-generation`,
    );
  }, 240_000);

  test('the line about the ceiling does not name a release the declaration would have dropped as well', async () => {
    const { first, shas, releases } = await manifestedReleases(2);
    const [oldest = '', rollbackTarget = '', serving = ''] = shas;

    const lines = await consoleOf(async () => {
      await cleanupReleases(
        ReleaseOptionsSchema.parse({
          ...first,
          sha: serving,
          nodeProfileFile: await profileFile(ceilingOf(1)),
        }),
      );
    });

    /* Two declared, held by the serving release and the manifest's target: the oldest is out either way. */
    expect(await releases()).toEqual([rollbackTarget, serving].sort());
    const applied = lines.find((line) => line.startsWith('✓ node retention ceiling'));
    expect(applied).toBe(
      '✓ node retention ceiling 1 applied: the project declares 2, keeping 2',
    );
    expect(applied).not.toContain(oldest.slice(0, 12));
  }, 240_000);

  test('a ceiling above what a project declares changes nothing, and a profile without one reads as none', async () => {
    expect(
      await readNodeGenerationCeiling({
        nodeProfileFile: await profileFile(ceilingOf(9)),
      }),
    ).toBe(9);
    expect(
      await readNodeGenerationCeiling({ nodeProfileFile: await profileFile() }),
    ).toBeNull();
    expect(await readNodeGenerationCeiling({})).toBeNull();
  });

  test('a ceiling of zero, one that is not a whole number, or a file of another shape stops the pass by name', async () => {
    for (const bad of [
      ceilingOf(0),
      ceilingOf(1.5),
      ceilingOf(11),
      ceilingOf('2'),
      { maxGenerations: 2 },
    ])
      await expect(
        readNodeGenerationCeiling({ nodeProfileFile: await profileFile(bad) }),
      ).rejects.toThrow('node-release-retention-unreadable');
  });

  test('a file that is not JSON stops the pass by name, with its path', async () => {
    const nodeProfileFile = await profileFile();
    const file = path.join(path.dirname(nodeProfileFile), NODE_RELEASE_RETENTION_FILE);
    for (const text of ['{ "schema": "release-retention/v1", "maxGenerations": ', '']) {
      await writeFile(file, text);
      await expect(readNodeGenerationCeiling({ nodeProfileFile })).rejects.toThrow(
        `node-release-retention-unreadable: ${file}:`,
      );
    }
  });

  test('the node profile does not carry the ceiling, so an engine that reads the profile strictly is not stopped by it', async () => {
    expect(
      HostAppsProfileSchema.safeParse({
        ...PROFILE,
        releaseRetention: { maxGenerations: 2 },
      }).success,
    ).toBe(false);
  });
});
