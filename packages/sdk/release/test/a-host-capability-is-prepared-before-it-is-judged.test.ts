import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseHostRequirement } from '../src/contract/adapters.ts';
import type { ReleaseDatabaseCapability } from '../src/contract/database-adapters.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { prepareHostRequirements } from '../src/engine/candidate.ts';
import { verifyCurrentRelease } from '../src/engine/current-verification.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

type Fixture = Awaited<ReturnType<typeof createReleaseFixture>>;

/*
 * A capability that lives outside the release root and that a package inside the candidate
 * decides: one file under the fixture root stands for it. `check` reads a file of the candidate,
 * as a real one runs a program from the candidate's dependencies, so it can be asked only where
 * the candidate stands. `host.reachable` is the download: a test turns it off between runs.
 */
function externalRuntime(
  runtime: string,
  options: {
    requirement?: ReleaseHostRequirement['requirement'];
    prepared?: () => Promise<void>;
  } = {},
) {
  const events: string[] = [];
  const host = { reachable: true };
  const requirement: ReleaseHostRequirement = {
    id: 'external-runtime',
    requirement: options.requirement ?? 'required',
    remediation: 'Let the host reach the runtime download',
    async prepare(context) {
      events.push('prepare');
      if (!(await Bun.file(path.join(context.releaseRoot, 'package.json')).exists()))
        throw new Error('the candidate is not installed yet');
      if (!(await Bun.file(runtime).exists())) {
        if (!host.reachable) throw new Error('download host unreachable');
        await Bun.write(runtime, 'installed');
      }
      await options.prepared?.();
    },
    async check(context) {
      events.push('check');
      if (!(await Bun.file(path.join(context.releaseRoot, 'package.json')).exists()))
        throw new Error('the candidate is not installed yet');
      if (!(await Bun.file(runtime).exists()))
        throw new Error('the runtime is not on this host');
    },
  };
  return { events, host, requirement };
}

function migratingBeforeBuild(databaseState: string): ReleaseDatabaseCapability {
  return {
    adapter: {
      id: 'file-database',
      safetyPolicy: () => ({
        migrationsRoot: 'migrations',
        migrationFile: 'migration.sql',
        unsafeSqlPattern: 'DROP TABLE',
        reviewedMigrations: [],
      }),
      async inspect() {
        return (await Bun.file(databaseState).exists())
          ? { ready: true, pending: [], details: 'migrated' }
          : { ready: false, pending: ['001_add_column'], details: 'pending' };
      },
      async assertSafe(_releaseRoot, status) {
        return status.pending.map((migration) => ({
          migration,
          basis: 'sql-scan',
          reason: null,
        }));
      },
    },
    migrate: {
      executable: 'bun',
      args: ['-e', `await Bun.write(${JSON.stringify(databaseState)}, 'migrated')`],
    },
    seed: { executable: 'bun', args: ['scripts/seed.ts'] },
    ordering: 'migrate-before-build',
  };
}

async function attemptOf(options: Parameters<typeof createReleaseLayout>[0]) {
  return ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(createReleaseLayout(options).attemptReportPath, 'utf8')),
  );
}

/** The routes a project whose builds read the database can release by. */
const ROUTES_THAT_CAN_MIGRATE_FIRST: ReadonlyArray<'auto' | 'bootstrap'> = [
  'auto',
  'bootstrap',
];

/** One more commit on the fixture's branch, pushed; its SHA. */
async function nextCommit(fixture: Fixture, name: string): Promise<string> {
  await writeFile(path.join(fixture.publisherRoot, `${name}.txt`), `${name}\n`);
  await git(fixture.publisherRoot, 'add', `${name}.txt`);
  await git(fixture.publisherRoot, 'commit', '-m', name);
  await git(fixture.publisherRoot, 'push', 'origin', 'main');
  return git(fixture.publisherRoot, 'rev-parse', 'HEAD');
}

describe('a host capability a release can prepare', () => {
  test('is on the host before it is judged and before the project preflight starts', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const preflightRan = path.join(fixture.root, 'preflight-ran');
    const preflightRanWhenPrepared: boolean[] = [];
    const { events, requirement } = externalRuntime(runtime, {
      prepared: async () => {
        // sleeps: the window in which a preflight started beside the preparation would have run.
        await Bun.sleep(500);
        preflightRanWhenPrepared.push(await Bun.file(preflightRan).exists());
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project: defineReleaseProject({
        ...fixture.project,
        hostRequirements: [requirement],
        commands: {
          ...fixture.project.commands,
          /* The project's own preflight uses the runtime, as a browser check of its own would. */
          preflight: {
            executable: 'bun',
            args: [
              '-e',
              `await Bun.write(${JSON.stringify(preflightRan)}, 'ran'); if (!(await Bun.file(${JSON.stringify(runtime)}).exists())) { console.error('preflight ran before the runtime was prepared'); process.exit(1); }`,
            ],
          },
        },
      }),
    });

    await runRelease(options);

    /* The last check is the run's closing verification of what now serves: it prepares nothing. */
    expect(events).toEqual(['prepare', 'check', 'check']);
    expect(preflightRanWhenPrepared).toEqual([false]);
    expect(await Bun.file(preflightRan).text()).toBe('ran');
    expect(await getActiveReleaseSha(createReleaseLayout(options))).toBe(options.sha);
    expect((await attemptOf(options)).status).toBe('verified');
  });

  test('is prepared by the first release of an empty production', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, requirement } = externalRuntime(runtime);
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'bootstrap',
      project: defineReleaseProject({
        ...fixture.project,
        hostRequirements: [requirement],
      }),
    });

    await runRelease(options);

    expect(events).toEqual(['prepare', 'check']);
    expect(await Bun.file(runtime).text()).toBe('installed');
    expect(await getActiveReleaseSha(createReleaseLayout(options))).toBe(options.sha);
  });

  test('that cannot be prepared stops the release before anything is activated', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, host, requirement } = externalRuntime(runtime);
    host.reachable = false;
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      project: defineReleaseProject({
        ...fixture.project,
        hostRequirements: [requirement],
      }),
    });

    await expect(runRelease(options)).rejects.toThrow(
      'Required host capability could not be prepared: external-runtime. Let the host reach the runtime download',
    );

    expect(events).toEqual(['prepare']);
    const attempt = await attemptOf(options);
    expect(attempt.status).toBe('failed');
    expect(attempt.stage).toBe('preflight');
    expect(attempt.failureDetail).toContain('download host unreachable');
    expect(attempt.processActivation).toBeNull();
    expect(await getActiveReleaseSha(createReleaseLayout(options))).toBeNull();
  });

  for (const command of ROUTES_THAT_CAN_MIGRATE_FIRST) {
    test(`is prepared before a migration where the build reads the database (${command})`, async () => {
      const fixture = await createReleaseFixture();
      const runtime = path.join(fixture.root, 'external-runtime');
      const databaseState = path.join(fixture.root, 'database-state');
      const migratedWhenPrepared: boolean[] = [];
      const { events, requirement } = externalRuntime(runtime, {
        prepared: async () => {
          migratedWhenPrepared.push(await Bun.file(databaseState).exists());
        },
      });
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command,
        project: defineReleaseProject({
          ...fixture.project,
          hostRequirements: [requirement],
          database: migratingBeforeBuild(databaseState),
        }),
      });

      await runRelease(options);

      /* Once with the sources, before the database stages; once more in the preflight after them. */
      expect(events.slice(0, 3)).toEqual(['prepare', 'prepare', 'check']);
      expect(migratedWhenPrepared).toEqual([false, true]);
      const attempt = await attemptOf(options);
      expect(attempt.status).toBe('verified');
      expect(attempt.database.migrationsApplied).toBeTrue();
    });

    test(`that cannot be prepared refuses that release with its database untouched (${command})`, async () => {
      const fixture = await createReleaseFixture();
      const runtime = path.join(fixture.root, 'external-runtime');
      const databaseState = path.join(fixture.root, 'database-state');
      const { events, host, requirement } = externalRuntime(runtime);
      host.reachable = false;
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command,
        project: defineReleaseProject({
          ...fixture.project,
          hostRequirements: [requirement],
          database: migratingBeforeBuild(databaseState),
        }),
      });

      await expect(runRelease(options)).rejects.toThrow(
        'Required host capability could not be prepared: external-runtime',
      );

      expect(events).toEqual(['prepare']);
      expect(await Bun.file(databaseState).exists()).toBeFalse();
      const attempt = await attemptOf(options);
      expect(attempt.stage).toBe('prepare');
      expect(attempt.database.migrationsApplied).toBeFalse();
      expect(await getActiveReleaseSha(createReleaseLayout(options))).toBeNull();
    });
  }

  test('is asked of a rehearsal only once its candidate stands, and prepared again for a retained one', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, host, requirement } = externalRuntime(runtime);
    const rehearse = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      project: defineReleaseProject({
        ...fixture.project,
        hostRequirements: [requirement],
      }),
    });

    /* No candidate stands yet, so nothing is asked of the host before the candidate is prepared. */
    await runRelease(rehearse);
    expect(events).toEqual(['prepare', 'check']);

    /* The runtime is lost after the rehearsal: the evidence sealed with it does not stand in for it. */
    await Bun.file(runtime).delete();
    events.length = 0;
    await runRelease(rehearse);
    expect(events).toEqual(['prepare', 'check', 'prepare', 'check']);
    expect(await Bun.file(runtime).text()).toBe('installed');

    /* Lost again on a host that cannot fetch it: the refusal belongs to the stage that asked. */
    await Bun.file(runtime).delete();
    host.reachable = false;
    events.length = 0;
    await expect(runRelease(rehearse)).rejects.toThrow(
      'Required host capability could not be prepared: external-runtime',
    );
    expect(events).toEqual(['prepare']);
    expect((await attemptOf(rehearse)).stage).toBe('prepare');
  });

  test('is prepared again by the deploy of a rehearsed candidate, which stops where it cannot be', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, host, requirement } = externalRuntime(runtime);
    const project = defineReleaseProject({
      ...fixture.project,
      hostRequirements: [requirement],
    });
    await runRelease(ReleaseOptionsSchema.parse({ ...fixture.options, project }));
    const sha = await nextCommit(fixture, 'second');
    const rehearse = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha,
      project,
    });
    await runRelease(rehearse);
    const receipt: unknown = JSON.parse(
      await readFile(createReleaseLayout(rehearse).rehearsalReceiptPath, 'utf8'),
    );
    const deploy = ReleaseOptionsSchema.parse({
      ...rehearse,
      command: 'deploy',
      candidateDigest: Reflect.get(Object(receipt), 'candidateDigest'),
    });

    await Bun.file(runtime).delete();
    host.reachable = false;
    events.length = 0;
    await expect(runRelease(deploy)).rejects.toThrow(
      'Required host capability could not be prepared: external-runtime',
    );
    expect(events).toEqual(['prepare']);
    expect((await attemptOf(deploy)).stage).toBe('candidate');
    expect(await getActiveReleaseSha(createReleaseLayout(deploy))).toBe(fixture.sha);

    host.reachable = true;
    events.length = 0;
    await runRelease(deploy);

    /* The last check is the run's closing verification of what now serves. */
    expect(events).toEqual(['prepare', 'check', 'check']);
    expect(await Bun.file(runtime).text()).toBe('installed');
    expect(await getActiveReleaseSha(createReleaseLayout(deploy))).toBe(sha);
  });

  test('is brought back for a rolled-back release once it serves, and never holds the rollback', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 3 });
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, host, requirement } = externalRuntime(runtime);
    const project = defineReleaseProject({
      ...fixture.project,
      hostRequirements: [requirement],
    });
    await runRelease(ReleaseOptionsSchema.parse({ ...fixture.options, project }));
    const second = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'auto',
      sha: await nextCommit(fixture, 'second'),
      project,
    });
    await runRelease(second);
    const rollbackTo = (sha: string, expectedCurrent: string) =>
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'rollback',
        sha,
        plan: undefined,
        expectedCurrent,
        project,
      });

    /* The owner removed the runtime the retained release uses; the rollback puts it back. */
    await Bun.file(runtime).delete();
    events.length = 0;
    await runRelease(rollbackTo(fixture.sha, second.sha));
    expect(events).toEqual(['prepare']);
    expect(await Bun.file(runtime).text()).toBe('installed');
    expect(await getActiveReleaseSha(createReleaseLayout(second))).toBe(fixture.sha);

    /* A host that cannot fetch it still rolls back: the switch is not held by a download. */
    await Bun.file(runtime).delete();
    host.reachable = false;
    events.length = 0;
    await runRelease(rollbackTo(second.sha, fixture.sha));
    expect(events).toEqual(['prepare']);
    expect(await Bun.file(runtime).exists()).toBeFalse();
    expect(await getActiveReleaseSha(createReleaseLayout(second))).toBe(second.sha);
  });

  test('of a probe is prepared only when the plan selects that probe', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, requirement } = externalRuntime(runtime);
    const project = defineReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'page',
          phase: 'post-activation',
          prerequisites: [requirement],
          async verify() {},
        },
      ],
    });

    await runRelease(ReleaseOptionsSchema.parse({ ...fixture.options, project }));
    expect(events).toEqual([]);
    expect(await Bun.file(runtime).exists()).toBeFalse();

    await runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'auto',
        sha: await nextCommit(fixture, 'second'),
        project,
        plan: { ...fixtureReleasePlan, probes: ['page'] },
      }),
    );
    expect(events.slice(0, 2)).toEqual(['prepare', 'check']);
    expect(await Bun.file(runtime).text()).toBe('installed');
  });

  test('is never prepared by a verification of what already serves', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, requirement } = externalRuntime(runtime);
    const project = defineReleaseProject({
      ...fixture.project,
      hostRequirements: [requirement],
    });
    await runRelease(ReleaseOptionsSchema.parse({ ...fixture.options, project }));
    events.length = 0;

    await verifyCurrentRelease(project, 'filesystem', fixture.options.plan);
    expect(events).toEqual(['check']);

    /* The runtime is gone: the verification says so and installs nothing. */
    await Bun.file(runtime).delete();
    events.length = 0;
    await expect(
      verifyCurrentRelease(project, 'filesystem', fixture.options.plan),
    ).rejects.toThrow('Required host capability failed: external-runtime');
    expect(events).toEqual(['check']);
    expect(await Bun.file(runtime).exists()).toBeFalse();
  });

  test('that is optional and cannot be prepared is left to its check', async () => {
    const fixture = await createReleaseFixture();
    const runtime = path.join(fixture.root, 'external-runtime');
    const { events, host, requirement } = externalRuntime(runtime, {
      requirement: 'optional',
    });
    host.reachable = false;
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: defineReleaseProject({
        ...fixture.project,
        hostRequirements: [requirement],
      }),
    });

    await runRelease(options);
    expect(events).toEqual(['prepare', 'check']);
    await prepareHostRequirements(options, {});
    expect(events).toEqual(['prepare', 'check', 'prepare']);
    expect((await attemptOf(options)).status).toBe('verified');
  });
});
