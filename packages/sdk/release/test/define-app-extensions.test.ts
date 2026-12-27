import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withSitesAsParts } from '../src/app/app-static-sites.ts';
import {
  bunApi,
  bunWorker,
  defineApp,
  nextApp,
  telegramBot,
} from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { deriveRoutesAndAvailability } from '../src/app/expand-app-traffic.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import type { RouteTlsDeclaration } from '../src/contract/routing.ts';

const tempRoot = temporaryRoots();

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function createMonorepoFixture(options?: {
  rootScripts?: Record<string, string>;
  apiScripts?: Record<string, string>;
  webScripts?: Record<string, string>;
  workerScripts?: Record<string, string>;
  passportSites?: ReadonlyArray<{
    domain: string;
    environment: string;
    target: string;
    port?: number;
  }>;
}): Promise<string> {
  const root = await tempRoot('define-app-ext-mono-');
  await mkdir(path.join(root, 'apps/api/src'), { recursive: true });
  await mkdir(path.join(root, 'apps/web/src'), { recursive: true });
  await mkdir(path.join(root, 'apps/worker/src'), { recursive: true });
  await writeFile(path.join(root, 'bun.lock'), '{}\n');
  await writeJson(path.join(root, 'package.json'), {
    name: 'sample-mono',
    version: '2026.12.10.1',
    private: true,
    workspaces: ['apps/*'],
    scripts: {
      check: 'true',
      test: 'true',
      ...(options?.rootScripts ?? {}),
    },
  });
  await writeJson(path.join(root, 'apps/api/package.json'), {
    name: '@sample/api',
    scripts: {
      build: 'true',
      ...(options?.apiScripts ?? {}),
    },
  });
  await writeJson(path.join(root, 'apps/web/package.json'), {
    name: '@sample/web',
    scripts: {
      build: 'true',
      ...(options?.webScripts ?? {}),
    },
  });
  await writeJson(path.join(root, 'apps/worker/package.json'), {
    name: '@sample/worker',
    scripts: {
      build: 'true',
      ...(options?.workerScripts ?? {}),
    },
  });
  await writeJson(path.join(root, '.passport.json'), {
    schemaVersion: 1,
    identity: { project: 'sample-mono', repositoryId: 'example/sample-mono' },
    ...(options?.passportSites !== undefined
      ? { domain: { sites: options.passportSites } }
      : {}),
  });
  return root;
}

async function createSinglePackageFixture(options?: {
  scripts?: Record<string, string>;
}): Promise<string> {
  const root = await tempRoot('define-app-ext-single-');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/index.ts'), 'export {};\n');
  await writeFile(path.join(root, 'bun.lock'), '{}\n');
  await writeJson(path.join(root, 'package.json'), {
    name: 'sample-bot',
    version: '2026.12.10.1',
    private: true,
    scripts: {
      check: 'true',
      test: 'true',
      build: 'true',
      ...(options?.scripts ?? {}),
    },
  });
  await writeJson(path.join(root, '.passport.json'), {
    schemaVersion: 1,
    identity: { project: 'sample-bot', repositoryId: 'example/sample-bot' },
  });
  return root;
}

describe('defineApp extensions and expandApp parity', () => {
  test('forwards custom portEnvironmentName on bunApi and nextApp and names it in refuseRolePort', async () => {
    const root = await createMonorepoFixture();
    const app = defineApp({
      id: 'custom-ports',
      roles: {
        api: bunApi({ dir: 'apps/api', portEnvironmentName: 'API_PORT' }),
        web: nextApp({ dir: 'apps/web', portEnvironmentName: 'WEB_PORT' }),
      },
    });
    const expanded = await expandApp(app, root);
    expect(expanded.project.environmentNames?.ports).toEqual(['API_PORT', 'WEB_PORT']);
    expect(
      expanded.project.processes.find((process) => process.name === 'custom-ports-api')
        ?.portEnv,
    ).toEqual(['API_PORT']);
    expect(
      expanded.project.processes.find((process) => process.name === 'custom-ports-web')
        ?.portEnv,
    ).toEqual(['WEB_PORT']);

    /* Negative controls: refuseRolePort names the declared portEnvironmentName instead of hardcoding PORT. */
    expect(() =>
      Reflect.apply(bunApi, undefined, [{ port: 4000, portEnvironmentName: 'API_PORT' }]),
    ).toThrow(
      /^role-port-issued-by-node: bunApi names port 4000, and a role's port is issued by the node it runs on, in API_PORT\. Delete port from bunApi/,
    );
    expect(() =>
      Reflect.apply(nextApp, undefined, [
        { port: 3000, portEnvironmentName: 'WEB_PORT' },
      ]),
    ).toThrow(
      /^role-port-issued-by-node: nextApp names port 3000, and a role's port is issued by the node it runs on, in WEB_PORT\. Delete port from nextApp/,
    );
    expect(() => Reflect.apply(bunApi, undefined, [{ port: 4000 }])).toThrow(
      /in PORT\. Delete port from bunApi/,
    );
  });

  test('forwards per-role unit and env merged over app.env.plain across all four presets', async () => {
    const root = await createMonorepoFixture();
    await mkdir(path.join(root, 'apps/bot/src'), { recursive: true });
    await writeJson(path.join(root, 'apps/bot/package.json'), {
      name: '@sample/bot',
      scripts: { build: 'true' },
    });

    const app = defineApp({
      id: 'custom-units',
      roles: {
        api: bunApi({
          dir: 'apps/api',
          unit: 'legacyapi.service',
          env: { SHARED: 'api-override', API_ONLY: '1' },
        }),
        web: nextApp({
          dir: 'apps/web',
          unit: 'legacyweb.service',
          env: { INTERNAL_API_URL: 'http://127.0.0.1:4000' },
        }),
        worker: bunWorker({
          dir: 'apps/worker',
          unit: 'legacyworker.service',
          env: { QUEUE_NAME: 'jobs' },
        }),
        bot: telegramBot({
          dir: 'apps/bot',
          apiRoot: 'https://api.telegram.org',
          unit: 'legacybot.service',
          env: { TELEGRAM_PROXY_URL: 'http://127.0.0.1:8081' },
        }),
      },
      env: {
        plain: { SHARED: 'app-default', GLOBAL_FLAG: 'on' },
      },
    });
    const expanded = await expandApp(app, root);

    const targetUnits = Object.fromEntries(
      (expanded.project.runtimeManifest?.targets ?? []).map((target) => [
        target.id,
        target.kind === 'systemd' ? target.unit : undefined,
      ]),
    );
    expect(targetUnits).toEqual({
      api: 'legacyapi.service',
      web: 'legacyweb.service',
      worker: 'legacyworker.service',
      bot: 'legacybot.service',
    });

    const processEnvByName = Object.fromEntries(
      expanded.project.processes.map((process) => [process.name, process.environment]),
    );
    expect(processEnvByName['custom-units-api']).toEqual({
      SHARED: 'api-override',
      GLOBAL_FLAG: 'on',
      API_ONLY: '1',
    });
    expect(processEnvByName['custom-units-web']).toEqual({
      SHARED: 'app-default',
      GLOBAL_FLAG: 'on',
      INTERNAL_API_URL: 'http://127.0.0.1:4000',
    });
    expect(processEnvByName['custom-units-worker']).toEqual({
      SHARED: 'app-default',
      GLOBAL_FLAG: 'on',
      QUEUE_NAME: 'jobs',
    });
    expect(processEnvByName['custom-units-bot']).toEqual({
      SHARED: 'app-default',
      GLOBAL_FLAG: 'on',
      TELEGRAM_PROXY_URL: 'http://127.0.0.1:8081',
    });

    /* Negative controls: invalid unit names are refused at declaration time. */
    expect(() => bunApi({ unit: 'missing-suffix' })).toThrow();
    expect(() => bunWorker({ unit: '../escape.service' })).toThrow();
  });

  test('forwards role tls to derived routes and excludes www. redirect aliases from availabilityTargets when apex is present', async () => {
    const externalTls: RouteTlsDeclaration = {
      owner: 'external',
      certificateFile: '/etc/letsencrypt/live/example.com/fullchain.pem',
      keyFile: '/etc/letsencrypt/live/example.com/privkey.pem',
    };
    const nodeTls: RouteTlsDeclaration = {
      owner: 'node-owned',
      certificateFile: '/etc/ssl/node/api.crt',
      keyFile: '/etc/ssl/node/api.key',
    };
    const root = await createMonorepoFixture({
      passportSites: [
        { domain: 'api.example.com', environment: 'production', target: 'api' },
        { domain: 'example.com', environment: 'production', target: 'web' },
        { domain: 'www.example.com', environment: 'production', target: 'web' },
      ],
    });
    const app = defineApp({
      id: 'tls-site',
      roles: {
        api: bunApi({ dir: 'apps/api', tls: nodeTls }),
        web: nextApp({ dir: 'apps/web', tls: externalTls }),
      },
    });

    const expanded = await expandApp(app, root, { environment: 'production' });
    expect(expanded.declaration.routes).toMatchObject([
      { id: 'api', targetId: 'api', tls: nodeTls },
      { id: 'web', targetId: 'web', tls: externalTls },
    ]);

    /* Direct traffic derivation verifies canonical www. exclusion and clean single-target IDs. */
    const derivedApexAndWww = deriveRoutesAndAvailability({
      app: withSitesAsParts(app),
      environment: 'production',
      placements: [
        { domain: 'api.example.com', environment: 'production', target: 'api' },
        { domain: 'example.com', environment: 'production', target: 'web' },
        { domain: 'www.example.com', environment: 'production', target: 'web' },
      ],
      routesNotApplicable: undefined,
    });
    expect(
      derivedApexAndWww.availabilityTargets.map((target) => ({
        id: target.id,
        url: target.url,
      })),
    ).toEqual([
      { id: 'api', url: 'https://api.example.com/health' },
      { id: 'web', url: 'https://example.com/' },
    ]);

    /* Negative control 1: standalone www.<domain> without its apex is NOT excluded. */
    const derivedSoloWww = deriveRoutesAndAvailability({
      app: withSitesAsParts(app),
      environment: 'production',
      placements: [
        { domain: 'www.solo.example.com', environment: 'production', target: 'web' },
      ],
      routesNotApplicable: undefined,
    });
    expect(
      derivedSoloWww.availabilityTargets.map((target) => ({
        id: target.id,
        url: target.url,
      })),
    ).toEqual([{ id: 'web', url: 'https://www.solo.example.com/' }]);

    /* Negative control 2: multi-domain target excludes only www. with matching apex and scopes remaining IDs. */
    const derivedMultiDomain = deriveRoutesAndAvailability({
      app: withSitesAsParts(app),
      environment: 'production',
      placements: [
        { domain: 'a.example.com', environment: 'production', target: 'web' },
        { domain: 'www.a.example.com', environment: 'production', target: 'web' },
        { domain: 'b.example.com', environment: 'production', target: 'web' },
      ],
      routesNotApplicable: undefined,
    });
    expect(
      derivedMultiDomain.availabilityTargets.map((target) => ({
        id: target.id,
        url: target.url,
      })),
    ).toEqual([
      { id: 'web:a.example.com', url: 'https://a.example.com/' },
      { id: 'web:b.example.com', url: 'https://b.example.com/' },
    ]);

    /* Negative control 3: relative TLS certificate paths are refused. */
    expect(() =>
      nextApp({
        tls: {
          owner: 'external',
          certificateFile: 'relative/cert.pem',
          keyFile: '/etc/ssl/key.pem',
        },
      }),
    ).toThrow(/certificate paths must be absolute/);
  });

  test('forwards sshAgent, shutdown, releaseTransition, processActivation, health.timeoutMs and exclusiveResource', async () => {
    const root = await createMonorepoFixture({
      passportSites: [
        { domain: 'api.example.com', environment: 'production', target: 'api' },
        { domain: 'app.example.com', environment: 'production', target: 'web' },
      ],
    });
    const zeroDowntimeApp = defineApp({
      id: 'ops-app',
      sshAgent: 'none',
      shutdown: { gracePeriodMs: 45_000, forceTimeoutMs: 10_000 },
      releaseTransition: {
        stateDirectory: 'runtime/release-transitions',
        publicSummary: 'commit-subject',
      },
      processActivation: 'zero-downtime',
      roles: {
        api: bunApi({
          dir: 'apps/api',
          health: { path: '/health', timeoutMs: 12_000 },
        }),
        web: nextApp({
          dir: 'apps/web',
          health: { path: '/ready', timeoutMs: 15_000 },
        }),
      },
    });
    const expanded = await expandApp(zeroDowntimeApp, root);
    expect(expanded.project.sshAgent).toBe('none');
    expect(expanded.declaration.shutdown).toEqual({
      gracePeriodMs: 45_000,
      forceTimeoutMs: 10_000,
    });
    expect(expanded.releaseTransition).toEqual({
      stateDirectory: 'runtime/release-transitions',
      publicSummary: 'commit-subject',
    });
    expect(expanded.project.processActivation.targetBindingStrategy).toBe(
      'zero-downtime',
    );
    expect(
      expanded.declaration.roles.find((role) => role.id === 'api')?.readiness,
    ).toMatchObject({ kind: 'http', path: '/health', timeoutMs: 12_000 });
    expect(
      expanded.declaration.roles.find((role) => role.id === 'web')?.readiness,
    ).toMatchObject({ kind: 'http', path: '/ready', timeoutMs: 15_000 });

    /* Exclusive resource overrides on bunApi and bunWorker with default disruptive activation. */
    const exclusiveApp = defineApp({
      id: 'excl-app',
      roles: {
        api: bunApi({
          dir: 'apps/api',
          exclusiveResource: 'telegram-polling:100001',
        }),
        worker: bunWorker({
          dir: 'apps/worker',
          exclusiveResource: 'worker-lock:jobs',
        }),
      },
    });
    const expandedExclusive = await expandApp(exclusiveApp, root);
    expect(expandedExclusive.project.processActivation.targetBindingStrategy).toBe(
      'disruptive',
    );
    expect(
      expandedExclusive.project.processes.find(
        (process) => process.name === 'excl-app-api',
      )?.exclusiveResource,
    ).toBe('telegram-polling:100001');
    expect(
      expandedExclusive.project.processes.find(
        (process) => process.name === 'excl-app-worker',
      )?.exclusiveResource,
    ).toBe('worker-lock:jobs');

    /* Negative controls: invalid ranges, unsafe paths, zero-downtime + exclusiveResource/non-HTTP, and banned bloat keys. */
    await expect(
      expandApp(
        defineApp({
          id: 'ops-app',
          processActivation: 'zero-downtime',
          roles: {
            api: bunApi({
              dir: 'apps/api',
              exclusiveResource: 'telegram-polling:100001',
            }),
          },
        }),
        root,
      ),
    ).rejects.toThrow(/exclusive resource/);
    expect(() => bunApi({ health: { path: '/health', timeoutMs: 50 } })).toThrow();
    expect(() => nextApp({ health: { path: '/', timeoutMs: 60_000 } })).toThrow();
    expect(() =>
      defineApp({
        id: 'bad-rt',
        roles: { api: bunApi() },
        releaseTransition: { stateDirectory: '../escape' },
      }),
    ).toThrow();
    expect(() =>
      Reflect.apply(defineApp, undefined, [
        {
          id: 'no-bloat',
          roles: { api: bunApi() },
          restorePoint: { executable: 'true', args: [] },
        },
      ]),
    ).toThrow(/unrecognized_keys|Unrecognized key/);
    expect(() =>
      Reflect.apply(defineApp, undefined, [
        {
          id: 'no-bloat-routes',
          roles: { api: bunApi() },
          routes: [],
        },
      ]),
    ).toThrow(/unrecognized_keys|Unrecognized key/);

    const notApplicableRoot = await createSinglePackageFixture();
    await writeJson(path.join(notApplicableRoot, '.passport.json'), {
      schemaVersion: 1,
      identity: { project: 'internal-api', repositoryId: 'example/internal-api' },
      domain: { placement: { routes: { notApplicable: 'internal only' } } },
    });
    await expect(
      expandApp(
        defineApp({
          id: 'internal-api',
          processActivation: 'zero-downtime',
          roles: { api: bunApi() },
        }),
        notApplicableRoot,
      ),
    ).rejects.toThrow(/availabilityMeasurementNotApplicable/);
  });

  test('gates.perRole: false skips attaching subpackage check and test scripts onto roles', async () => {
    const root = await createMonorepoFixture({
      apiScripts: { check: 'true', test: 'true' },
      webScripts: { check: 'true', test: 'true' },
    });

    const withDefaultPerRole = await expandApp(
      defineApp({
        id: 'gated-mono',
        roles: {
          api: bunApi({ dir: 'apps/api' }),
          web: nextApp({ dir: 'apps/web' }),
        },
      }),
      root,
    );
    const defaultGateIds = Object.keys(
      withDefaultPerRole.project.componentCommands?.gates ?? {},
    );
    expect(defaultGateIds).toContain('api-check');
    expect(defaultGateIds).toContain('api-test');
    expect(defaultGateIds).toContain('web-check');
    expect(defaultGateIds).toContain('web-test');

    const withoutPerRole = await expandApp(
      defineApp({
        id: 'gated-mono',
        roles: {
          api: bunApi({ dir: 'apps/api' }),
          web: nextApp({ dir: 'apps/web' }),
        },
        gates: { perRole: false },
      }),
      root,
    );
    expect(withoutPerRole.declaration.roles.map((role) => role.scripts)).toEqual([
      { build: 'build' },
      { build: 'build' },
    ]);
    const reducedGateIds = Object.keys(
      withoutPerRole.project.componentCommands?.gates ?? {},
    );
    expect(reducedGateIds).not.toContain('api-check');
    expect(reducedGateIds).not.toContain('api-test');
    expect(reducedGateIds).not.toContain('web-check');
    expect(reducedGateIds).not.toContain('web-test');
    expect(reducedGateIds).toContain('gated-mono-check');
    expect(reducedGateIds).toContain('gated-mono-test');
  });

  test('preserves single-role identity when the sole role key matches app.id without breaking named single roles', async () => {
    const root = await createSinglePackageFixture();

    const singleBot = await expandApp(
      defineApp({
        id: 'echo-bot',
        roles: {
          'echo-bot': telegramBot({
            apiRoot: 'https://api.telegram.org',
            exclusiveResource: 'telegram-polling:100002',
          }),
        },
        env: { secret: ['BOT_TOKEN'] },
      }),
      root,
    );
    expect(singleBot.declaration.roles).toEqual([]);
    expect(singleBot.project.processes).toHaveLength(1);
    expect(singleBot.project.processes[0]).toMatchObject({
      name: 'echo-bot',
      executable: 'dist/index.js',
      exclusiveResource: 'telegram-polling:100002',
    });
    expect(singleBot.project.runtimeManifest?.targets).toMatchObject([
      {
        id: 'echo-bot',
        kind: 'systemd',
        unit: 'echo-bot.service',
        operator: { app: 'echo-bot', process: 'echo-bot' },
        probes: ['echo-bot-readiness'],
      },
    ]);
    expect(singleBot.componentGraph.components).toMatchObject([
      {
        id: 'echo-bot',
        builds: ['echo-bot-build'],
        processes: ['echo-bot'],
      },
    ]);
    expect(
      singleBot.project.probes.map((probe) => ({ id: probe.id, process: probe.process })),
    ).toEqual([{ id: 'echo-bot-readiness', process: 'echo-bot' }]);
    expect(singleBot.project.availabilityMeasurementNotApplicable).toContain('Non-HTTP');

    /* Verify deploy config accepts the expanded single-role graph cleanly. */
    const deployConfig = defineReleaseDeployConfig({
      project: singleBot.project,
      componentGraph: singleBot.componentGraph,
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'devkit.config.ts'),
    });
    expect(deployConfig.componentGraph?.components[0]?.id).toBe('echo-bot');

    /* With stateExporter + application-state readiness, both probes use app.id without -bot suffix. */
    const statefulBot = await expandApp(
      defineApp({
        id: 'echo-bot',
        stateExporter: 'stitchkit-application-snapshot/v1',
        roles: {
          'echo-bot': telegramBot({
            apiRoot: 'https://api.telegram.org',
            readiness: { kind: 'application-state', timeoutMs: 15_000 },
          }),
        },
      }),
      root,
    );
    expect(
      statefulBot.project.probes.map((probe) => ({
        id: probe.id,
        process: probe.process,
      })),
    ).toEqual([
      { id: 'echo-bot-readiness', process: 'echo-bot' },
      { id: 'echo-bot-telegram', process: 'echo-bot' },
    ]);
    expect(statefulBot.project.processes[0]?.exclusiveResource).toBe(
      'telegram-polling:echo-bot',
    );

    /* Non-production staging keeps deployment prefix on process, unit and probe binding. */
    const stagingBot = await expandApp(
      defineApp({
        id: 'echo-bot',
        roles: {
          'echo-bot': telegramBot({ apiRoot: 'https://api.telegram.org' }),
        },
      }),
      root,
      { environment: 'staging' },
    );
    expect(stagingBot.project.processes[0]?.name).toBe('echo-bot-staging');
    expect(stagingBot.project.runtimeManifest?.targets[0]).toMatchObject({
      id: 'echo-bot',
      unit: 'echo-bot-staging.service',
    });
    expect(stagingBot.project.probes[0]?.process).toBe('echo-bot-staging');

    /* Single-role bunWorker with custom unit override and readiness probe keeps app.id identity. */
    const singleWorker = await expandApp(
      defineApp({
        id: 'queue-runner',
        roles: {
          'queue-runner': bunWorker({
            unit: 'custom-queue.service',
            probes: [
              {
                id: 'queue-runner-readiness',
                phase: 'post-activation',
                verify: async () => undefined,
              },
            ],
          }),
        },
      }),
      root,
    );
    expect(singleWorker.project.processes[0]?.name).toBe('queue-runner');
    expect(singleWorker.project.runtimeManifest?.targets[0]).toMatchObject({
      id: 'queue-runner',
      unit: 'custom-queue.service',
      probes: ['queue-runner-readiness'],
    });
    expect(singleWorker.project.probes.map((probe) => probe.id)).toEqual([
      'queue-runner-readiness',
    ]);

    /* Negative control 1: named single role (`bot`) keeps `<app>-bot` identity unchanged. */
    const namedBot = await expandApp(
      defineApp({
        id: 'echo-bot',
        roles: {
          bot: telegramBot({ apiRoot: 'https://api.telegram.org' }),
        },
      }),
      root,
    );
    expect(namedBot.project.processes[0]?.name).toBe('echo-bot-bot');
    expect(namedBot.project.runtimeManifest?.targets[0]).toMatchObject({
      id: 'bot',
      unit: 'echo-bot-bot.service',
    });
    expect(namedBot.project.probes[0]?.id).toBe('bot-readiness');

    /* Negative control 2: unsupported shorthand combinations fail closed instead of silently dropping fields. */
    await expect(
      expandApp(
        defineApp({
          id: 'echo-bot',
          roles: {
            'echo-bot': bunApi(),
          },
        }),
        root,
      ),
    ).rejects.toThrow('app-single-role-unsupported');
    await expect(
      expandApp(
        defineApp({
          id: 'echo-bot',
          roles: {
            'echo-bot': telegramBot({
              apiRoot: 'https://api.telegram.org',
              env: { CUSTOM_VAR: '1' },
            }),
          },
        }),
        root,
      ),
    ).rejects.toThrow('app-single-role-unsupported');
    await expect(
      expandApp(
        defineApp({
          id: 'echo-bot',
          roles: {
            'echo-bot': telegramBot({
              apiRoot: 'https://api.telegram.org',
              stopMs: 15_000,
            }),
          },
        }),
        root,
      ),
    ).rejects.toThrow('app-single-role-unsupported');
  });

  test('preserves commands.install auto-detection when package.json declares install:boundaries', async () => {
    const withBoundaries = await createSinglePackageFixture({
      scripts: { 'install:boundaries': 'bun install --frozen-lockfile' },
    });
    const expandedWithBoundaries = await expandApp(
      defineApp({
        id: 'boundary-app',
        roles: { bot: telegramBot({ apiRoot: 'https://api.telegram.org' }) },
      }),
      withBoundaries,
    );
    expect(expandedWithBoundaries.project.commands.install).toEqual({
      executable: 'bun',
      args: ['run', 'install:boundaries'],
      buildResourceLimits: { memoryMb: 512 },
    });

    /* Negative control: without install:boundaries, install stays bun install --frozen-lockfile. */
    const withoutBoundaries = await createSinglePackageFixture();
    const expandedWithout = await expandApp(
      defineApp({
        id: 'plain-app',
        roles: { bot: telegramBot({ apiRoot: 'https://api.telegram.org' }) },
      }),
      withoutBoundaries,
    );
    expect(expandedWithout.project.commands.install).toEqual({
      executable: 'bun',
      args: ['install', '--frozen-lockfile'],
    });
  });
});
