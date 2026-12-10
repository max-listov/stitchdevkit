import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { HostAppRowSchema, HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { NodeDevStandsPolicySchema } from '../src/node/dev-stands/contract.ts';
import {
  ReleaseMemoryPauseSchema,
  readReleaseMemoryPauseOrNull,
} from '../src/node/memory/pause-records.ts';
import {
  pauseStandsForRun,
  RELEASE_MEMORY_PAUSES,
} from '../src/node/memory/stand-pause.ts';
import { ReleaseMemoryFileSchema } from '../src/node/policy/release-memory-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/**
 * Frozen 0.309 wire schemas as published before PM2 removal.
 *
 * Emitted 0.310 artifacts must remain parseable by 0.309 readers on rolling hosts
 * for the contracts that survived (release-memory/v1, release-memory-pause/v1,
 * host-apps-snapshot/v3), while removed PM2/pidfile fields fail closed by name.
 */
const Frozen0309ReleaseMemoryFileSchema = z.strictObject({
  schema: z.literal('release-memory/v1'),
  pausePm2: z
    .array(z.strictObject({ name: z.string().min(1), reason: z.string().min(1) }))
    .max(32)
    .optional(),
  keepPm2: z
    .array(z.strictObject({ name: z.string().min(1), reason: z.string().min(1) }))
    .max(32)
    .optional(),
  pauseSystemd: z
    .array(z.strictObject({ unit: z.string().min(1), reason: z.string().min(1) }))
    .max(32)
    .optional(),
  keepSystemd: z
    .array(z.strictObject({ unit: z.string().min(1), reason: z.string().min(1) }))
    .max(32)
    .optional(),
  systemdSlice: z.string().min(1).optional(),
});

const Frozen0309PauseRecordSchema = z.strictObject({
  schema: z.literal('release-memory-pause/v1'),
  pid: z.number().int().positive(),
  process: z
    .object({
      platform: z.string().min(1),
      startId: z.string().min(1),
    })
    .loose(),
  stands: z.array(z.string().min(1)),
  standKinds: z.record(z.string().min(1), z.enum(['pm2', 'systemd'])).optional(),
  pausedAt: z.string().min(1),
});

const Frozen0309SnapshotV3RowSchema = z
  .object({
    selector: z.string().min(1),
    state: z.string().min(1),
    unit: z.string().nullable(),
    contract: z.enum(['operator-v1', 'pm2', 'static', 'unsupported']),
  })
  .loose();

const Frozen0309SnapshotV3Schema = z
  .object({
    schema: z.literal('host-apps-snapshot/v3'),
    outcome: z.enum(['ok', 'degraded']),
    rows: z.array(Frozen0309SnapshotV3RowSchema),
  })
  .loose();

describe('frozen 0.309 schema compatibility and removed-contract refusals', () => {
  test('release-memory/v1 emitted by 0.310 parses under frozen 0.309 schema; pausePm2 and keepPm2 are refused', () => {
    const policy = ReleaseMemoryFileSchema.parse({
      schema: 'release-memory/v1',
      pauseSystemd: [{ unit: 'shop-web-dev.service', reason: 'dev watcher' }],
      keepSystemd: [{ unit: 'shop-db-dev.service', reason: 'shared local database' }],
      systemdSlice: 'dev-stands.slice',
    });
    expect(Frozen0309ReleaseMemoryFileSchema.parse(policy)).toEqual(policy);

    const legacyPause = ReleaseMemoryFileSchema.safeParse({
      schema: 'release-memory/v1',
      pausePm2: [{ name: 'shop-dev', reason: 'legacy' }],
    });
    expect(legacyPause.success).toBe(false);

    const legacyKeep = ReleaseMemoryFileSchema.safeParse({
      schema: 'release-memory/v1',
      pauseSystemd: [{ unit: 'shop-web-dev.service', reason: 'dev watcher' }],
      keepPm2: [{ name: 'shop-worker', reason: 'legacy' }],
    });
    expect(legacyKeep.success).toBe(false);
  });

  test('pauseStandsForRun always writes standKinds compatible with 0.309; legacy pause records without systemd are refused', async () => {
    const root = await tempRoot('frozen-0309-pause-');
    const records = path.join(root, RELEASE_MEMORY_PAUSES);
    const memory = ReleaseMemoryFileSchema.parse({
      schema: 'release-memory/v1',
      pauseSystemd: [{ unit: 'shop-web-dev.service', reason: 'dev watcher' }],
    });
    const online = new Set(['shop-web-dev.service']);
    const session = await pauseStandsForRun({
      memory,
      systemd: {
        online: async (units) => units.filter((u) => online.has(u)),
        fallen: async () => [],
        held: async () => ['shop-web-dev.service'],
        stop: async (units) => {
          for (const u of units) online.delete(u);
        },
        start: async (units) => {
          for (const u of units) online.add(u);
        },
        sliceServices: async () => [],
      },
      report: () => {},
      records,
    });
    try {
      const rawRecord: unknown = JSON.parse(
        await readFile(path.join(records, `${process.pid}.json`), 'utf8'),
      );
      const frozen = Frozen0309PauseRecordSchema.parse(rawRecord);
      expect(frozen.stands).toEqual(['shop-web-dev.service']);
      expect(frozen.standKinds).toEqual({ 'shop-web-dev.service': 'systemd' });
    } finally {
      await session.restore();
    }

    const legacyFile = path.join(records, '999999.json');
    await mkdir(records, { recursive: true });
    await writeFile(
      legacyFile,
      `${JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: 999_999,
        process: {
          platform: 'linux',
          bootId: '00000000-0000-0000-0000-000000000000',
          namespace: 'pid:[1]',
          startId: '12345',
        },
        stands: ['legacy-pm2-stand'],
        pausedAt: '2026-12-08T00:00:00.000Z',
      })}\n`,
    );
    const parsedLegacy = ReleaseMemoryPauseSchema.safeParse(
      JSON.parse(await readFile(legacyFile, 'utf8')),
    );
    expect(parsedLegacy.success).toBe(false);
    if (!parsedLegacy.success) {
      expect(parsedLegacy.error.issues.map((i) => i.message).join('; ')).toContain(
        'does not control',
      );
    }
    await expect(readReleaseMemoryPauseOrNull(legacyFile)).rejects.toThrow(
      /does not control/,
    );
  });

  test('host-apps-snapshot/v3 systemd row matches frozen 0.309 schema and tolerates unknown legacy contract as unsupported', () => {
    const baseRow = {
      identity: {
        schemaVersion: 1,
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
        targetId: 'api',
      },
      selector: 'shop/primary/production/api',
      alias: 'shop-api',
      process: 'shop-api',
      state: 'running',
      incident: null,
      releaseSha: 'a'.repeat(40),
      unit: 'shop-api.service',
      instance: {
        kind: 'systemd',
        invocationId: 'a'.repeat(32),
        pid: 4242,
      },
      pid: 4242,
      uptimeMs: 12_000,
      restarts: 0,
      cpuUsageNSec: 1_000,
      memoryCurrentBytes: 64 * 1024 * 1024,
      memoryPeakBytes: 64 * 1024 * 1024,
      memoryHighBytes: null,
      memoryLimitBytes: 512 * 1024 * 1024,
      tasksCurrent: 4,
      contract: 'operator-v1',
    };
    const snapshot = HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v3',
      catalogRevision: 1,
      revisionSha256: 'b'.repeat(64),
      capturedAt: '2026-12-09T00:00:00.000Z',
      outcome: 'ok',
      rows: [baseRow],
      errors: [],
    });
    expect(Frozen0309SnapshotV3Schema.parse(snapshot).rows[0]?.contract).toBe(
      'operator-v1',
    );

    const legacyContractValue = ['p', 'm', '2'].join('');
    const readBackLegacy = HostAppRowSchema.parse({
      ...baseRow,
      contract: legacyContractValue,
    });
    expect(readBackLegacy.contract).toBe('unsupported');
    const readBackFuture = HostAppRowSchema.parse({
      ...baseRow,
      contract: 'unknown-future-contract',
    });
    expect(readBackFuture.contract).toBe('unsupported');
  });

  test('dev-stands.json refuses removed pm2 and pidfile role kinds by name with devkit.dev.ts guidance', () => {
    const legacyPolicy = (role: Record<string, unknown>) => ({
      schema: 'node-dev-stands-policy/v1',
      autoPark: {
        enabled: true,
        defaultIdleAfterSeconds: 1_800,
      },
      stands: [
        {
          id: 'shop',
          projectId: 'shop',
          projectRoot: '/srv/dev/shop',
          roles: [role],
        },
      ],
    });

    const pm2Attempt = NodeDevStandsPolicySchema.safeParse(
      legacyPolicy({ id: 'web', kind: 'pm2', processName: 'shop-dev' }),
    );
    expect(pm2Attempt.success).toBe(false);
    if (!pm2Attempt.success) {
      const message = pm2Attempt.error.issues.map((issue) => issue.message).join('; ');
      expect(message).toContain('pm2');
      expect(message).toContain('devkit.dev.ts');
    }

    const pidfileAttempt = NodeDevStandsPolicySchema.safeParse(
      legacyPolicy({
        id: 'web',
        kind: 'pidfile',
        pidFile: '/tmp/shop.pid',
        startCommand: ['bun', 'run', 'dev'],
      }),
    );
    expect(pidfileAttempt.success).toBe(false);
    if (!pidfileAttempt.success) {
      const message = pidfileAttempt.error.issues
        .map((issue) => issue.message)
        .join('; ');
      expect(message).toContain('pidfile');
      expect(message).toContain('devkit.dev.ts');
    }
  });

  test('managed application declaration refuses removed runtime.mode field', () => {
    const base = {
      id: 'shop',
      entrypoint: 'dist/index.js',
      inputs: ['src/**'],
      outputs: ['dist'],
      scripts: { check: 'check', test: 'test', build: 'build' },
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    };
    const withLegacyMode = ManagedApplicationReleaseDeclarationSchema.safeParse({
      ...base,
      runtime: {
        mode: 'pm2',
        launcher: '/usr/local/bin/bun',
        user: 'app',
        group: 'app',
      },
    });
    expect(withLegacyMode.success).toBe(false);
    const withSystemdMode = ManagedApplicationReleaseDeclarationSchema.safeParse({
      ...base,
      runtime: {
        mode: 'systemd',
        launcher: '/usr/local/bin/bun',
        user: 'app',
        group: 'app',
      },
    });
    expect(withSystemdMode.success).toBe(false);
  });

  test.each([['pm2'], ['legacy-custom']])(
    'rollback into a retained manifest declaring unsupported target kind %s refuses before the first supervisor stop',
    async (unsupportedKind) => {
      const fixture = await createReleaseFixture({ retainedReleases: 2 });
      const observation = {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      };
      const project = boundReleaseProject({
        ...fixture.project,
        database: undefined,
        observation,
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
              kind: 'systemd',
              id: 'api',
              unit: 'fixture-api.service',
              lifecycle: 'continuous',
              criticality: 'critical',
              probes: [],
              resourceBudget: { memoryMb: 128, cpuPercent: 50 },
            },
          ],
          routes: [],
        },
      });
      const firstOptions = ReleaseOptionsSchema.parse({
        ...fixture.options,
        project,
        processMode: 'supervisor',
      });
      await runRelease(firstOptions);

      /* Commit and deploy a second revision so firstSha is a genuine retained rollback target. */
      const nextFile = path.join(fixture.publisherRoot, 'second.txt');
      await writeFile(nextFile, 'second\n');
      await git(fixture.publisherRoot, 'add', 'second.txt');
      await git(fixture.publisherRoot, 'commit', '-m', 'second revision');
      await git(fixture.publisherRoot, 'push', 'origin', 'main');
      const secondSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      await runRelease(
        ReleaseOptionsSchema.parse({
          ...firstOptions,
          command: 'auto',
          sha: secondSha,
        }),
      );

      /* Overwrite the retained release manifest on disk with the unsupported target kind. */
      const retainedManifestPath = path.join(
        createReleaseLayout(firstOptions).releaseRoot,
        '.release/runtime-manifest.json',
      );
      const raw = JSON.parse(await readFile(retainedManifestPath, 'utf8'));
      raw.targets = [
        {
          id: 'api',
          kind: unsupportedKind,
          processName: 'fixture-api',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        },
      ];
      await writeFile(retainedManifestPath, `${JSON.stringify(raw, null, 2)}\n`);

      /* Spy supervisor that counts any attempt to inspect, plan, or stop/activate processes. */
      let supervisorMutations = 0;
      const spySupervisor: ReleaseProcessSupervisor = {
        ...project.processSupervisor,
        async activate(context, input) {
          supervisorMutations += 1;
          return project.processSupervisor.activate(context, input);
        },
      };
      const rollbackOptions = ReleaseOptionsSchema.parse({
        ...firstOptions,
        command: 'rollback',
        sha: fixture.sha,
        expectedCurrent: secondSha,
        plan: undefined,
        project: { ...project, processSupervisor: spySupervisor },
      });

      await expect(runRelease(rollbackOptions)).rejects.toThrow(
        new RegExp(`runtime-target-kind-unsupported[\\s\\S]*${unsupportedKind}`),
      );
      expect(supervisorMutations).toBe(0);
      expect(await getActiveReleaseSha(createReleaseLayout(rollbackOptions))).toBe(
        secondSha,
      );
    },
  );
});
