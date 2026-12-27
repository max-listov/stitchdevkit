import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { bunApi, bunWorker, defineApp } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import type { DefineManagedApplicationReleaseInput } from '../src/managed-application/managed-application-release.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { httpAvailabilityMeasurement } from '../src/release/availability-http.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import {
  buildReleaseExplain,
  explainReleaseProject,
} from '../src/release/project-explain.ts';
import {
  assertReleasePlan,
  inspectReleasePlan,
} from '../src/release/project-explain-assert.ts';
import type { ReleasePlanExpectation } from '../src/release/project-explain-assert-contract.ts';
import {
  diffReleaseExplain,
  formatReleaseExplainDiff,
} from '../src/release/project-explain-diff.ts';
import {
  RELEASE_EXPLAIN_DIFF_SCHEMA,
  ReleaseExplainDiffSchema,
} from '../src/release/project-explain-diff-schema.ts';
import {
  NODE_ANSWERED_FIELDS,
  parseReleaseExplain,
  RELEASE_EXPLAIN_SCHEMA,
  ReleaseExplainReaderSchema,
  ReleaseExplainSchema,
} from '../src/release/project-explain-schema.ts';

const tempRoot = temporaryRoots();

function sampleManagedRelease(
  overrides: {
    includeWorker?: boolean;
    universalGates?: Array<{ id: string; script: string }>;
    checkScript?: string;
    includeRoute?: boolean;
    strategy?: 'zero-downtime' | 'disruptive';
    routePathPrefix?: string;
  } = {},
) {
  const includeWorker = overrides.includeWorker ?? true;
  const includeRoute = overrides.includeRoute ?? true;
  const strategy = overrides.strategy ?? 'zero-downtime';
  const input: DefineManagedApplicationReleaseInput = {
    application: {
      id: 'example-suite',
      scripts: {
        check: overrides.checkScript ?? 'check',
        test: 'test',
      },
      universalGates: overrides.universalGates ?? [{ id: 'lint', script: 'lint' }],
      gateExecution: 'source',
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
      roles: [
        bunApiRole({
          id: 'api',
          dir: 'apps/api',
          entrypoint: 'apps/api/dist/index.js',
          portEnvironmentName: 'API_PORT',
          healthPath: '/health',
          inputs: ['apps/api/**', 'packages/shared/**'],
          scripts: {
            check: 'check:api',
            test: 'test:api',
            build: 'build:api',
          },
        }),
        nextAppRole({
          id: 'web',
          dir: 'apps/web',
        }),
        ...(includeWorker
          ? [
              bunApiRole({
                id: 'worker',
                dir: 'apps/worker',
                entrypoint: 'apps/worker/dist/worker.js',
                portEnvironmentName: 'WORKER_PORT',
                healthPath: '/ready',
                singleInstance: { maxPauseMs: 5_000 },
              }),
            ]
          : []),
      ],
      routes: includeRoute
        ? [
            {
              id: 'api',
              targetId: 'api',
              pathPrefix: overrides.routePathPrefix ?? '/api',
              exposure: 'public',
              tls: { owner: 'none' },
            },
          ]
        : [],
      release: {
        migrations: {
          engine: 'prisma',
          root: 'prisma/migrations',
          lockFile: 'prisma/migrations/migration_lock.toml',
        },
      },
    },
    project: {
      branch: 'main',
      stateDirectories: ['logs', 'runtime'],
      productReleaseNotApplicable: 'fixture without product version',
      environmentNames: {
        required: ['APP_SECRET', 'DATABASE_URL'],
      },
      ...(strategy === 'zero-downtime'
        ? {
            processActivation: { targetBindingStrategy: 'zero-downtime' },
            availabilityMeasurement: httpAvailabilityMeasurement({
              probeId: 'api-readiness',
              targets: [{ id: 'api', url: 'https://api.example.test/health' }],
              sampleIntervalMs: 500,
              preWindowMs: 2_000,
              postWindowMs: 2_000,
              timeoutMs: 15_000,
            }),
          }
        : {
            processActivation: { targetBindingStrategy: 'disruptive' },
            availabilityMeasurementNotApplicable:
              'fixture explicitly selects disruptive switching',
          }),
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      commands: { install: { executable: 'bun', args: ['-e', '0'] } },
    },
  };
  return defineManagedApplicationRelease(input);
}

async function runExplainCommandCapture(
  args: string[],
  managed = sampleManagedRelease(),
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await runReleaseProjectCommand({
      declaration: {
        managedApplicationRelease: managed,
      },
      projectRoot: '/tmp/example-suite',
      args,
      write: (text) => stdout.push(text),
      writeError: (text) => stderr.push(text),
    });
    const exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
    return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.exitCode = previousExitCode;
  }
}

describe('release-explain/v1 schema, plan diffing, CLI --diff and semantic assertions', () => {
  test('explainReleaseProject and buildReleaseExplain emit strict validated release-explain/v1 covering roles, components, commands, probes, routes, trafficSwitching and nodeFacts', async () => {
    const managed = sampleManagedRelease();
    const explain = buildReleaseExplain({
      project: managed.project,
      componentGraph: managed.componentGraph,
    });
    const parsed = ReleaseExplainSchema.parse(explain);
    expect(parsed.schema).toBe(RELEASE_EXPLAIN_SCHEMA);
    expect(parsed.id).toBe('example-suite');
    expect(parsed.branch).toBe('main');
    expect(parsed.roles.map((r) => r.id)).toEqual(['api', 'web', 'worker']);
    expect(parsed.components.map((c) => c.id)).toContain('api');
    expect(parsed.universalGates).toContain('lint');
    expect(parsed.commands.gates.executable).toBe('bun');
    expect(parsed.componentCommands?.gates).toBeDefined();
    expect(parsed.processes.map((p) => p.name)).toEqual([
      'example-suite-api',
      'example-suite-web',
      'example-suite-worker',
    ]);
    expect(parsed.probes.length).toBeGreaterThan(0);
    expect(parsed.routes).toEqual([
      expect.objectContaining({
        id: 'api',
        targetId: 'api',
        pathPrefix: '/api',
        exposure: 'public',
      }),
    ]);
    expect(parsed.trafficSwitching?.strategy).toBe('zero-downtime');
    expect(parsed.environmentNames?.required).toContain('APP_SECRET');
    expect(parsed.migrations).toEqual({
      engine: 'prisma',
      root: 'prisma/migrations',
      lockFile: 'prisma/migrations/migration_lock.toml',
    });
    expect(parsed.nodeFacts).toEqual({
      resolvedOn: 'node',
      fields: [...NODE_ANSWERED_FIELDS],
      ask: 'explain --node',
    });

    // Repository-only explain must never emit top-level node-answered fields.
    for (const field of NODE_ANSWERED_FIELDS) {
      expect(Object.hasOwn(parsed, field)).toBe(false);
    }

    // With explicit nodeFacts, nodeFacts section is validated cleanly.
    const withNode = buildReleaseExplain({
      project: managed.project,
      componentGraph: managed.componentGraph,
      nodeFacts: {
        schema: 'deployment-facts-read/v1',
        identity: {
          schemaVersion: 1,
          projectId: 'example-suite',
          deploymentId: 'primary',
          environment: 'production',
        },
        node: 'example-node',
        deploymentRoot: '/srv/example-suite',
        appsRoot: '/srv',
        facts: {
          repositoryRoot: '/srv/example-suite/repo',
          environmentFile: '/srv/example-suite/env/production.env',
          runtimeRoot: '/srv/example-suite/runtime',
          productReleaseRegistryFile: '/srv/example-suite/registry.json',
        },
      },
    });
    const parsedNode = ReleaseExplainSchema.parse(withNode);
    expect('node' in parsedNode.nodeFacts && parsedNode.nodeFacts.node).toBe(
      'example-node',
    );

    // Also validates plans compiled from defineApp().
    const appDir = await tempRoot('explain-define-app-');
    await mkdir(path.join(appDir, 'apps/api'), { recursive: true });
    await mkdir(path.join(appDir, 'apps/worker'), { recursive: true });
    await writeFile(
      path.join(appDir, 'package.json'),
      `${JSON.stringify({
        name: 'demo-app',
        private: true,
        scripts: { check: 'bun run check', test: 'bun test' },
      })}\n`,
    );
    await writeFile(
      path.join(appDir, 'apps/api/package.json'),
      `${JSON.stringify({
        name: 'demo-api',
        private: true,
        scripts: { build: 'bun build', check: 'bun check', test: 'bun test' },
      })}\n`,
    );
    await writeFile(
      path.join(appDir, 'apps/worker/package.json'),
      `${JSON.stringify({
        name: 'demo-worker',
        private: true,
        scripts: { build: 'bun build', check: 'bun check', test: 'bun test' },
      })}\n`,
    );
    const appCompiled = await expandApp(
      defineApp({
        id: 'demo-app',
        roles: {
          api: bunApi({ dir: 'apps/api', health: '/healthz' }),
          worker: bunWorker({ dir: 'apps/worker' }),
        },
      }),
      appDir,
    );
    const appExplain = ReleaseExplainSchema.parse(
      JSON.parse(explainReleaseProject(appCompiled.project)),
    );
    expect(appExplain.schema).toBe('release-explain/v1');
    expect(appExplain.roles.map((r) => r.id)).toEqual(['api', 'worker']);
  });

  test('ReleaseExplainReaderSchema tolerates additive fields while refusing schema mismatch or missing core fields', () => {
    const base = buildReleaseExplain({ project: sampleManagedRelease().project });
    const futureExtended = {
      ...base,
      futureRolloutWindow: { maxMinutes: 15 },
      roles: base.roles.map((role) => ({ ...role, futureTier: 'primary' })),
      routes: base.routes.map((route) => ({ ...route, futureHeaderPolicy: 'strict' })),
    };

    const parsed = parseReleaseExplain(futureExtended);
    expect(parsed.schema).toBe('release-explain/v1');
    expect(parsed.id).toBe('example-suite');
    expect(ReleaseExplainReaderSchema.safeParse(futureExtended).success).toBe(true);

    // Negative control: wrong schema version is refused.
    expect(
      ReleaseExplainReaderSchema.safeParse({ ...base, schema: 'release-explain/v2' })
        .success,
    ).toBe(false);
    // Negative control: missing required fields is refused.
    const withoutRoles = { ...base, roles: undefined };
    expect(ReleaseExplainReaderSchema.safeParse(withoutRoles).success).toBe(false);
  });

  test('diffReleaseExplain detects structural changes across sections and ignores ephemeral capability and additive unknown fields', () => {
    const beforeManaged = sampleManagedRelease();
    const before = buildReleaseExplain({
      project: beforeManaged.project,
      componentGraph: beforeManaged.componentGraph,
    });
    const sameWithExtra = {
      ...before,
      futureAdditiveField: { ok: true },
      executionCapability: {
        schema: 'execution-capability/v1',
        host: { kind: 'local', label: 'builder-a' },
      },
    };
    const unchanged = ReleaseExplainDiffSchema.parse(
      diffReleaseExplain(before, sameWithExtra),
    );
    expect(unchanged.schema).toBe(RELEASE_EXPLAIN_DIFF_SCHEMA);
    expect(unchanged.status).toBe('unchanged');
    expect(unchanged.changes).toEqual([]);
    expect(unchanged.summary).toEqual({ added: 0, removed: 0, changed: 0, total: 0 });
    expect(formatReleaseExplainDiff(unchanged)).toContain('unchanged');

    const afterManaged = sampleManagedRelease({
      includeWorker: false,
      universalGates: [
        { id: 'lint', script: 'lint' },
        { id: 'policy', script: 'policy' },
      ],
      checkScript: 'check:strict',
      includeRoute: false,
      strategy: 'disruptive',
    });
    const after = buildReleaseExplain({
      project: afterManaged.project,
      componentGraph: afterManaged.componentGraph,
    });
    const diff = ReleaseExplainDiffSchema.parse(diffReleaseExplain(before, after));
    expect(diff.status).toBe('changed');
    expect(diff.summary.added + diff.summary.removed + diff.summary.changed).toBe(
      diff.summary.total,
    );
    expect(diff.summary.total).toBe(diff.changes.length);
    const sections = new Set(diff.changes.map((c) => c.section));
    expect(sections.has('roles')).toBe(true);
    expect(sections.has('gates')).toBe(true);
    expect(sections.has('processes')).toBe(true);
    expect(sections.has('routes')).toBe(true);
    expect(sections.has('trafficSwitching')).toBe(true);

    const formatted = formatReleaseExplainDiff(diff);
    expect(formatted).toContain('- roles.worker:');
    expect(formatted).toContain('~ components.universalGates:');
    expect(formatted).toContain('- routes.api:');
    expect(formatted).toContain('- trafficSwitching:');
  });

  test('CLI explain --json and explain --diff <baseline.json> return predictable status and exit codes', async () => {
    const dir = await tempRoot('explain-cli-');
    const baselinePath = path.join(dir, 'baseline.json');

    const initial = await runExplainCommandCapture(['explain', '--json']);
    expect(initial.exitCode).toBe(0);
    const parsedInitial = ReleaseExplainSchema.parse(JSON.parse(initial.stdout));
    expect(parsedInitial.schema).toBe('release-explain/v1');
    await writeFile(baselinePath, initial.stdout);

    // Unchanged diff -> exit 0.
    const sameDiff = await runExplainCommandCapture([
      'explain',
      '--diff',
      baselinePath,
      '--json',
    ]);
    expect(sameDiff.exitCode).toBe(0);
    const parsedSameDiff = ReleaseExplainDiffSchema.parse(JSON.parse(sameDiff.stdout));
    expect(parsedSameDiff.status).toBe('unchanged');

    // Changed diff -> exit 1 with structured diff JSON & readable text output.
    const mutatedManaged = sampleManagedRelease({
      includeWorker: false,
      routePathPrefix: '/v2',
    });
    const changedJson = await runExplainCommandCapture(
      ['explain', '--diff', baselinePath, '--json'],
      mutatedManaged,
    );
    expect(changedJson.exitCode).toBe(1);
    const parsedChangedDiff = ReleaseExplainDiffSchema.parse(
      JSON.parse(changedJson.stdout),
    );
    expect(parsedChangedDiff.status).toBe('changed');
    expect(parsedChangedDiff.changes.some((c) => c.path === 'roles.worker')).toBe(true);
    expect(
      parsedChangedDiff.changes.some((c) => c.path === 'routes.api.pathPrefix'),
    ).toBe(true);

    const changedText = await runExplainCommandCapture(
      ['explain', '--diff', baselinePath],
      mutatedManaged,
    );
    expect(changedText.exitCode).toBe(1);
    expect(changedText.stdout).toContain('- roles.worker:');

    // Negative controls: missing file -> exit 1; malformed JSON -> exit 1; bad flag -> exit 2.
    const missingFile = await runExplainCommandCapture([
      'explain',
      '--diff',
      path.join(dir, 'does-not-exist.json'),
    ]);
    expect(missingFile.exitCode).toBe(1);
    expect(missingFile.stderr).toContain('cannot read explain baseline');

    const badJsonPath = path.join(dir, 'corrupt.json');
    await writeFile(badJsonPath, '{ not valid json');
    const badJson = await runExplainCommandCapture(['explain', '--diff', badJsonPath]);
    expect(badJson.exitCode).toBe(1);
    expect(badJson.stderr).toContain('not a valid release-explain/v1 document');

    const badFlag = await runExplainCommandCapture(['explain', '--bogus']);
    expect(badFlag.exitCode).toBe(2);
    expect(badFlag.stderr).toContain('Usage:');
  });

  test('assertReleasePlan stays green on additive fields in explain and fails with exact message on real plan regressions', () => {
    const managed = sampleManagedRelease();
    const explain = buildReleaseExplain({
      project: managed.project,
      componentGraph: managed.componentGraph,
    });
    const expectation: ReleasePlanExpectation = {
      id: 'example-suite',
      branch: 'main',
      roles: {
        api: {
          cwd: 'apps/api',
          portEnv: ['API_PORT'],
        },
        web: {
          cwd: 'apps/web',
        },
        worker: {
          portEnv: ['WORKER_PORT'],
          singleInstance: { maxPauseMs: 5_000 },
        },
      },
      components: {
        api: {
          inputsInclude: ['apps/api/**'],
        },
      },
      universalGates: ['lint'],
      commands: {
        install: { executable: 'bun' },
      },
      routes: {
        api: {
          targetId: 'api',
          pathPrefix: '/api',
          exposure: 'public',
        },
      },
      trafficSwitching: {
        strategy: 'zero-downtime',
        routes: ['api'],
      },
      environmentNames: {
        required: ['APP_SECRET', 'DATABASE_URL'],
      },
      migrations: {
        engine: 'prisma',
        root: 'prisma/migrations',
      },
    };

    assertReleasePlan(explain, expectation);

    // Key guarantee: additive fields in a future release-explain/v1 do NOT break consumer semantic tests.
    const explainWithAdditiveFields = {
      ...explain,
      futureRolloutPolicy: { canaryPercent: 10 },
      newMetadata: { schemaRevision: '2026-12' },
      roles: explain.roles.map((r) => ({
        ...r,
        futureScalingHint: 'auto',
      })),
      probes: explain.probes.map((p) => ({
        ...p,
        futureRetryCount: 3,
      })),
    };
    const checked = inspectReleasePlan(explainWithAdditiveFields, expectation);
    expect(checked.ok).toBe(true);
    expect(checked.violations).toEqual([]);
    assertReleasePlan(explainWithAdditiveFields, expectation);

    // Negative controls: removing a role, changing a universal gate, or dropping a route fails with exact paths.
    const missingWorker = sampleManagedRelease({ includeWorker: false });
    expect(() =>
      assertReleasePlan(
        buildReleaseExplain({
          project: missingWorker.project,
          componentGraph: missingWorker.componentGraph,
        }),
        expectation,
      ),
    ).toThrow('roles.worker');

    const droppedUniversalGate = sampleManagedRelease({ universalGates: [] });
    const gateCheck = inspectReleasePlan(
      buildReleaseExplain({
        project: droppedUniversalGate.project,
        componentGraph: droppedUniversalGate.componentGraph,
      }),
      expectation,
    );
    expect(gateCheck.ok).toBe(false);
    expect(gateCheck.violations.some((v) => v.path === 'universalGates')).toBe(true);

    const droppedRoute = sampleManagedRelease({ includeRoute: false });
    expect(() =>
      assertReleasePlan(
        buildReleaseExplain({
          project: droppedRoute.project,
          componentGraph: droppedRoute.componentGraph,
        }),
        expectation,
      ),
    ).toThrow('routes.api');

    const switchedToDisruptive = sampleManagedRelease({ strategy: 'disruptive' });
    expect(() =>
      assertReleasePlan(
        buildReleaseExplain({
          project: switchedToDisruptive.project,
          componentGraph: switchedToDisruptive.componentGraph,
        }),
        expectation,
      ),
    ).toThrow('trafficSwitching.strategy');
  });
});
