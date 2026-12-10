import { expect, test } from 'bun:test';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { readServingComposition } from '../src/plan/serving-composition.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createProcessScopedFixture } from './fixtures/process-scoped-reuse.ts';
import { createReleaseFixture } from './project-fixture.ts';

for (const selected of [['web'], ['tma'], ['web', 'tma']])
  test(`${selected.join('+')} verifies deferred migrations without changing retained backend/worker`, async () => {
    const fixture = await createProcessScopedFixture({
      names: ['backend', 'worker', 'web', 'tma'],
    });
    const database = fixture.base.project.database;
    if (!database) throw new Error('missing database fixture');
    let inspected = 0;
    let safetyChecked = 0;
    let seedInspected = 0;
    let contentCalls = 0;
    const refuseContent = async () => {
      contentCalls++;
      throw new Error('deferred content must not be selected');
    };
    const project = boundReleaseProject({
      ...fixture.project,
      content: {
        id: 'backend-content',
        components: ['backend'],
        overwriteScopes: [],
        inspect: refuseContent,
        backup: refuseContent,
        apply: refuseContent,
      },
      database: {
        ...database,
        adapter: {
          ...database.adapter,
          inspect: async () => {
            inspected++;
            return { ready: false, pending: ['deferred-backend'], details: 'pending' };
          },
          assertSafe: async () => {
            safetyChecked++;
            throw new Error('deferred database must not be selected');
          },
        },
        migrate: {
          executable: 'bun',
          args: ['-e', "throw new Error('unexpected migrate')"],
        },
        seed: { executable: 'bun', args: ['-e', "throw new Error('unexpected seed')"] },
        inspectSeed: async () => {
          seedInspected++;
          return 'absent';
        },
      },
    });
    const initial = ReleaseOptionsSchema.parse({ ...fixture.options, project });
    await runRelease(initial);
    const retained = fixture.snapshot();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => Response.json({ backend: fixture.snapshot().backend?.releaseSha }),
    });
    try {
      await appendFile(path.join(fixture.base.publisherRoot, 'bun.lock'), '\n');
      await Bun.write(
        path.join(
          fixture.base.publisherRoot,
          'migrations/deferred-backend/migration.sql',
        ),
        'ALTER TABLE fixture ADD COLUMN deferred INTEGER;\n',
      );
      for (const component of selected)
        await Bun.write(
          path.join(fixture.base.publisherRoot, `packages/${component}/change.ts`),
          'export const selected = true;\n',
        );
      await git(
        fixture.base.publisherRoot,
        'add',
        'bun.lock',
        'migrations/deferred-backend/migration.sql',
        ...selected.map((name) => `packages/${name}/change.ts`),
      );
      await git(
        fixture.base.publisherRoot,
        'commit',
        '-m',
        'frontend with deferred backend migration',
      );
      await git(fixture.base.publisherRoot, 'push', 'origin', 'main');
      const sha = await git(fixture.base.publisherRoot, 'rev-parse', 'HEAD');
      const options = ReleaseOptionsSchema.parse({
        ...initial,
        command: 'auto',
        sha,
        plan: {
          ...fixture.plan([...selected].sort()),
          servingComposition: await readServingComposition(fixture.base.runtimeRoot),
        },
      });
      expect(options.plan?.databaseImpact).toBeFalse();
      if (!options.plan) throw new Error('missing selected plan');
      await runRelease(options);
      const layout = createReleaseLayout(options);
      const attempt = ReleaseAttemptSchema.parse(
        await Bun.file(layout.attemptReportPath).json(),
      );
      expect(attempt.status).toBe('verified');
      expect(attempt.database.mode).toBe('skipped-no-impact');
      expect(attempt.database.mutationPossible).toBeFalse();
      const standalone = await verifyRelease(
        ReleaseOptionsSchema.parse({ ...options, command: 'verify', plan: undefined }),
        {},
        { logWindow: 'verification' },
      );
      expect(standalone.capabilities[database.adapter.id]).toBe('not-checked');
      expect(standalone.plan).toEqual(options.plan);
      expect(fixture.snapshot().backend).toEqual(retained.backend);
      expect(fixture.snapshot().worker).toEqual(retained.worker);
      expect(await (await fetch(server.url)).json()).toEqual({ backend: initial.sha });
      expect(inspected).toBe(0);
      expect(safetyChecked).toBe(0);
      expect(seedInspected).toBe(0);
      expect(contentCalls).toBe(0);
    } finally {
      await server.stop(true);
    }
  }, 60_000);

test('database-selected and historical standalone verification remain strict; rollback keeps its explicit exception', async () => {
  const fixture = await createReleaseFixture();
  const database = fixture.project.database;
  if (!database) throw new Error('missing database fixture');
  let state: 'ready' | 'pending' | 'unavailable' = 'ready';
  let inspected = 0;
  const project = boundReleaseProject({
    ...fixture.project,
    database: {
      ...database,
      adapter: {
        ...database.adapter,
        inspect: async () => {
          inspected++;
          if (state === 'unavailable') throw new Error('controlled database unavailable');
          return {
            ready: state === 'ready',
            pending: state === 'pending' ? ['pending'] : [],
            details: state,
          };
        },
      },
    },
  });
  const options = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    processMode: 'supervisor',
  });
  await runRelease(options);
  const standalone = ReleaseOptionsSchema.parse({
    ...options,
    command: 'verify',
    plan: undefined,
  });
  expect((await verifyRelease(standalone, {})).capabilities[database.adapter.id]).toBe(
    'passed',
  );
  state = 'pending';
  await expect(verifyRelease(standalone, {})).rejects.toThrow(
    'Database has pending migrations',
  );
  state = 'unavailable';
  await expect(verifyRelease(standalone, {})).rejects.toThrow(
    'controlled database unavailable',
  );
  const calls = inspected;
  expect(
    (await verifyRelease(standalone, {}, { databaseMode: 'not-checked' })).capabilities[
      database.adapter.id
    ],
  ).toBe('not-checked');
  expect(inspected).toBe(calls);
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  if (!metadata.activationPlan) throw new Error('missing activation plan');
  await writeReleaseMetadata(layout, {
    ...metadata,
    activationPlan: { ...metadata.activationPlan, databaseImpact: false },
  });
  await expect(verifyRelease(standalone, {})).rejects.toThrow(
    'Verification plan differs',
  );
  expect(inspected).toBe(calls);
  const { activationPlan: _plan, ...historical } = metadata;
  await writeReleaseMetadata(layout, historical);
  await expect(verifyRelease(standalone, {})).rejects.toThrow(
    'controlled database unavailable',
  );
  expect(inspected).toBe(calls + 1);
}, 60_000);

for (const failure of ['inspection', 'safety'])
  test(`selected database ${failure} refusal precedes mutation and activation`, async () => {
    const fixture = await createReleaseFixture();
    const database = fixture.project.database;
    if (!database) throw new Error('missing database fixture');
    const marker = path.join(fixture.root, 'unexpected-mutation');
    const project = boundReleaseProject({
      ...fixture.project,
      database: {
        ...database,
        migrate: {
          executable: 'bun',
          args: ['-e', `await Bun.write(${JSON.stringify(marker)}, 'mutated');`],
        },
        adapter: {
          ...database.adapter,
          inspect: async () => {
            if (failure === 'inspection')
              throw new Error('controlled inspection refusal');
            return { ready: false, pending: ['001_initial'], details: 'pending' };
          },
          assertSafe: async () => {
            throw new Error('controlled safety refusal');
          },
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project,
      processMode: 'supervisor',
    });
    await expect(runRelease(options)).rejects.toThrow(`controlled ${failure} refusal`);
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      await Bun.file(layout.attemptReportPath).json(),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.stages.some((stage) => stage.id === 'activate')).toBeFalse();
    expect(await Bun.file(marker).exists()).toBeFalse();
    expect((await readReleaseMetadata(layout)).activatedAt).toBeNull();
  }, 60_000);
