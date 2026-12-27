import { describe, expect, test } from 'bun:test';
import { withSitesAsParts } from '../src/app/app-static-sites.ts';
import { replayedAppTree } from '../src/app/app-tree.ts';
import {
  bunApi,
  bunWorker,
  defineApp,
  prisma,
  telegramBot,
} from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { deriveRoutesAndAvailability } from '../src/app/expand-app-traffic.ts';
import { extractDeclaredEnvNames } from '../src/cli/env.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { RouteTlsDeclaration } from '../src/contract/routing.ts';
import { createHttpProbe, createJsonProbe } from '../src/probes/http.ts';
import { httpAvailabilityMeasurement } from '../src/release/availability-http.ts';
import type { CapacityRetentionPolicy } from '../src/release/capacity-retention-contract.ts';

function sampleTree(options?: {
  rootScripts?: Record<string, string>;
  dbScripts?: Record<string, string>;
  placements?: { domain: string; environment: string; target: string }[];
  routesNotApplicable?: string;
}) {
  const rootManifest = JSON.stringify({
    name: 'multi-env-app',
    release: { kind: 'patch', audience: [], migration: '' },
    workspaces: ['packages/*'],
    scripts: options?.rootScripts ?? {
      check: 'true',
      test: 'true',
      build: 'true',
      'db:generate': 'true',
      'db:deploy': 'true',
      'db:release': 'true',
      'codegen:custom': 'true',
    },
  });
  const pkgManifest = JSON.stringify({
    scripts: { check: 'true', test: 'true', build: 'true' },
  });
  return replayedAppTree(
    {
      schema: 'app-tree/v1',
      files: {
        'package.json': rootManifest,
        'packages/api/package.json': pkgManifest,
        'packages/app/package.json': pkgManifest,
        'packages/worker/package.json': pkgManifest,
        'packages/db/package.json': JSON.stringify({
          scripts: options?.dbScripts ?? { 'db:generate': 'true', 'db:deploy': 'true' },
        }),
        '.passport.json': JSON.stringify({
          schemaVersion: 1,
          identity: { project: 'portal', repositoryId: 'example/portal' },
          domain: {
            ...(options?.routesNotApplicable !== undefined
              ? { placement: { routes: { notApplicable: options.routesNotApplicable } } }
              : {}),
            sites: options?.placements ?? [
              { domain: 'api.example.com', environment: 'production', target: 'api' },
              { domain: 'example.com', environment: 'production', target: 'web' },
              { domain: 'stage-api.example.com', environment: 'stage', target: 'api' },
              { domain: 'stage.example.com', environment: 'stage', target: 'web' },
            ],
          },
        }),
      },
      globs: {
        'packages/*/package.json': [
          'packages/api/package.json',
          'packages/app/package.json',
          'packages/db/package.json',
          'packages/worker/package.json',
        ],
      },
      shippingPaths: ['packages', 'package.json', 'bun.lock'],
    },
    import.meta.dir,
  );
}

const SAMPLE_RETENTION: CapacityRetentionPolicy = {
  schemaVersion: 1,
  rollbackGenerations: 2,
  evidenceTtlDays: 14,
  minimumStartFreeBytes: 2_000_000_000,
  minimumFreeBytes: 1_000_000_000,
  highUsedPercent: 85,
  lowUsedPercent: 70,
  classBudgets: {
    release: { highBytes: 5_000_000_000, lowBytes: 3_000_000_000 },
    worktree: { highBytes: 1_000_000_000, lowBytes: 500_000_000 },
    'origin-object': { highBytes: 500_000_000, lowBytes: 250_000_000 },
    'prepare-cache': { highBytes: 500_000_000, lowBytes: 250_000_000 },
    'build-cache': { highBytes: 1_000_000_000, lowBytes: 500_000_000 },
    'gate-cache': { highBytes: 500_000_000, lowBytes: 250_000_000 },
    evidence: { highBytes: 500_000_000, lowBytes: 250_000_000 },
  },
};

describe('defineApp multi-env parity, static parts, probes, epochs, retention, and prisma script', () => {
  test('expands production and stage with static part serving, per-env probes, availability, epochs, retention, and custom prisma script', async () => {
    const baseSiteProbe = createHttpProbe({
      id: 'public-site',
      url: 'https://example.com/',
      expectedStatus: 200,
      bodyIncludes: ['Portal'],
      phase: 'public',
    });
    const stageSiteProbe = createHttpProbe({
      id: 'public-site',
      url: 'https://stage.example.com/',
      expectedStatus: 200,
      bodyIncludes: ['Portal Stage'],
      phase: 'public',
    });
    const app = defineApp({
      id: 'portal',
      roles: {
        api: bunApi({ dir: 'packages/api', health: '/health' }),
      },
      parts: {
        app: {
          dir: 'packages/app',
          targetId: 'web',
          serving: {
            root: 'packages/app/dist/production',
            cleanUrls: true,
            immutablePrefixes: ['/assets/'],
            notFoundPage: '404.html',
          },
        },
      },
      routing: 'external',
      migrate: prisma({
        dir: 'packages/db',
        script: { script: 'db:release', memoryMb: 1024 },
      }),
      retention: SAMPLE_RETENTION,
      env: { secret: ['DATABASE_URL'], plain: { LOG_LEVEL: 'info' } },
      probes: [baseSiteProbe],
      environments: {
        production: {
          parts: {
            app: {
              outputs: ['packages/app/dist/production'],
              serving: { root: 'packages/app/dist/production' },
            },
          },
          probes: [
            createJsonProbe({
              id: 'public-api',
              url: 'https://api.example.com/health',
              expectedStatus: 200,
              releasePath: 'release',
              phase: 'public',
            }),
            createHttpProbe({
              id: 'telegram-get-me',
              url: 'https://api.telegram.org/bot-check',
              expectedStatus: 200,
              phase: 'public',
            }),
          ],
          availabilityMeasurement: httpAvailabilityMeasurement({
            probeId: 'public-api',
            sampleIntervalMs: 500,
            preWindowMs: 2_000,
            postWindowMs: 3_000,
            timeoutMs: 120_000,
            requestTimeoutMs: 450,
            targets: [
              { id: 'api', url: 'https://api.example.com/health' },
              { id: 'site', url: 'https://example.com/' },
            ],
          }),
          epochs: {
            extraLogs: [
              {
                id: 'nginx-site-access',
                kind: 'nginx-access',
                path: '/var/log/nginx/portal-prod-site.access.log',
              },
            ],
          },
          env: { secret: ['TELEGRAM_BOT_TOKEN'], plain: { APP_ENV: 'production' } },
        },
        stage: {
          parts: {
            app: {
              outputs: ['packages/app/dist/stage'],
              serving: { root: 'packages/app/dist/stage' },
            },
          },
          probes: [
            stageSiteProbe,
            createJsonProbe({
              id: 'public-api',
              url: 'https://stage-api.example.com/health',
              expectedStatus: 200,
              releasePath: 'release',
              phase: 'public',
            }),
          ],
          availabilityMeasurement: httpAvailabilityMeasurement({
            probeId: 'public-api',
            sampleIntervalMs: 500,
            preWindowMs: 2_000,
            postWindowMs: 3_000,
            timeoutMs: 120_000,
            requestTimeoutMs: 450,
            targets: [
              { id: 'api', url: 'https://stage-api.example.com/health' },
              { id: 'site', url: 'https://stage.example.com/' },
            ],
          }),
          epochs: {
            extraLogs: [
              {
                id: 'nginx-site-access',
                kind: 'nginx-access',
                path: '/var/log/nginx/portal-stage-site.access.log',
              },
            ],
          },
          env: { plain: { APP_ENV: 'stage' } },
        },
      },
    });

    const tree = sampleTree();
    const prod = await expandApp(app, tree.root, { environment: 'production', tree });
    const stage = await expandApp(app, tree.root, { environment: 'stage', tree });

    /* Product targets include every declared environment. */
    expect(prod.project.productRelease?.unit.targets).toEqual(['production', 'stage']);
    expect(prod.project.productRelease?.target).toBe('production');
    expect(stage.project.productRelease?.unit.targets).toEqual(['production', 'stage']);
    expect(stage.project.productRelease?.target).toBe('stage');

    /* External nginx: routing: 'external' emits zero managed routes. */
    expect(prod.project.runtimeManifest?.routes).toEqual([]);
    expect(stage.project.runtimeManifest?.routes).toEqual([]);

    /* Static part preserves base serving flags without Zod .default() clobbering. */
    const stageWebTarget = stage.project.runtimeManifest?.targets.find(
      (target) => target.kind === 'static' && target.id === 'web',
    );
    expect(stageWebTarget).toMatchObject({
      kind: 'static',
      id: 'web',
      serving: {
        root: 'packages/app/dist/stage',
        cleanUrls: true,
        immutablePrefixes: ['/assets/'],
        notFoundPage: '404.html',
      },
    });

    /* Top-level probes stay unbound (process: undefined) and merge cleanly by id per env. */
    expect(prod.project.probes.map((p) => [p.id, p.process])).toEqual([
      ['api-readiness', 'portal-api'],
      ['public-site', undefined],
      ['public-api', undefined],
      ['telegram-get-me', undefined],
    ]);
    expect(stage.project.probes.map((p) => [p.id, p.process])).toEqual([
      ['api-readiness', 'portal-stage-api'],
      ['public-site', undefined],
      ['public-api', undefined],
    ]);
    /* Stage override replaces base public-site probe in place rather than keeping base's verify fn. */
    expect(prod.project.probes.find((p) => p.id === 'public-site')?.verify).toBe(
      baseSiteProbe.verify,
    );
    expect(stage.project.probes.find((p) => p.id === 'public-site')?.verify).toBe(
      stageSiteProbe.verify,
    );

    /* Availability, epochs, retention, custom prisma script, and env merge all flow through. */
    expect(stage.project.availabilityMeasurement).toMatchObject({
      probeId: 'public-api',
      sampleIntervalMs: 500,
      preWindowMs: 2_000,
      postWindowMs: 3_000,
    });
    expect(prod.project.epochs?.extraLogs?.[0]?.path).toBe(
      '/var/log/nginx/portal-prod-site.access.log',
    );
    expect(stage.project.epochs?.extraLogs?.[0]?.path).toBe(
      '/var/log/nginx/portal-stage-site.access.log',
    );
    expect(stage.project.retention).toEqual(SAMPLE_RETENTION);
    expect(stage.project.database?.migrate).toEqual({
      executable: 'bun',
      args: ['run', 'db:release'],
      buildResourceLimits: { memoryMb: 1024 },
    });
    expect(prod.project.environmentNames?.required).toEqual([
      'DATABASE_URL',
      'TELEGRAM_BOT_TOKEN',
    ]);
    expect(stage.project.environmentNames?.required).toEqual(['DATABASE_URL']);
    expect(extractDeclaredEnvNames({ default: app }, stage.project)).toEqual({
      declaredSecrets: ['DATABASE_URL'],
      declaredPlain: ['APP_ENV', 'LOG_LEVEL'],
    });

    /* Undeclared environment fails closed at declaration expansion. */
    await expect(
      expandApp(app, tree.root, { environment: 'development', tree }),
    ).rejects.toThrow('app-environment-undeclared');
  });

  test('auto-derives routes and availability targets for served static parts when routes are enabled', async () => {
    const app = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      parts: {
        app: {
          dir: 'packages/app',
          targetId: 'web',
          outputs: ['packages/app/dist/production'],
          serving: { root: 'packages/app/dist/production', cleanUrls: true },
        },
      },
    });
    const tree = sampleTree();
    const expanded = await expandApp(app, tree.root, { tree });
    expect(
      expanded.project.runtimeManifest?.routes.map((route) => ({
        id: route.id,
        targetId: route.targetId,
        pathPrefix: route.pathPrefix,
      })),
    ).toEqual([
      { id: 'api', targetId: 'api', pathPrefix: '/' },
      { id: 'web', targetId: 'web', pathPrefix: '/' },
    ]);
    expect(expanded.project.availabilityMeasurement?.probeId).toBe('api-readiness');

    /* Directly verify static part domain is included in derived availabilityTargets (falsifies expand-app-traffic). */
    const derived = deriveRoutesAndAvailability({
      app: withSitesAsParts(app),
      environment: 'production',
      placements: [
        { domain: 'api.example.com', environment: 'production', target: 'api' },
        { domain: 'example.com', environment: 'production', target: 'web' },
      ],
      routesNotApplicable: undefined,
    });
    expect(derived.availabilityTargets).toEqual([
      { id: 'api', url: 'https://api.example.com/health' },
      { id: 'web', url: 'https://example.com/' },
    ]);

    /* Static part with NO HTTP roles falls back to public probe id and honors routesNotApplicable. */
    const staticOnlyApp = defineApp({
      id: 'portal',
      roles: { worker: bunWorker({ dir: 'packages/worker' }) },
      parts: {
        app: {
          dir: 'packages/app',
          targetId: 'web',
          outputs: ['packages/app/dist'],
          serving: { root: 'packages/app/dist' },
        },
      },
      probes: [
        createHttpProbe({
          id: 'public-web',
          url: 'https://example.com/',
          expectedStatus: 200,
          phase: 'public',
        }),
      ],
    });
    const staticOnlyTraffic = deriveRoutesAndAvailability({
      app: withSitesAsParts(staticOnlyApp),
      environment: 'production',
      placements: [{ domain: 'example.com', environment: 'production', target: 'web' }],
      routesNotApplicable: undefined,
    });
    expect(staticOnlyTraffic.availabilityTargets).toEqual([
      { id: 'web', url: 'https://example.com/' },
    ]);
    expect(staticOnlyTraffic.availabilityMeasurement?.probeId).toBe('public-web');
    const staticNotApplicable = deriveRoutesAndAvailability({
      app: withSitesAsParts({ ...staticOnlyApp, probes: undefined }),
      environment: 'production',
      placements: [],
      routesNotApplicable: 'behind private mesh',
    });
    expect(staticNotApplicable.availabilityMeasurementNotApplicable).toBe(
      'behind private mesh',
    );
  });

  test('app.generate skips looking up db:generate when prisma() is declared', async () => {
    const app = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      generate: 'codegen:custom',
      migrate: prisma({ dir: 'packages/db', script: 'db:release' }),
    });
    /* Omit db:generate from BOTH root and packages/db so deleting the guard fails closed. */
    const tree = sampleTree({
      rootScripts: {
        check: 'true',
        test: 'true',
        build: 'true',
        'codegen:custom': 'true',
        'db:release': 'true',
      },
      dbScripts: {},
    });
    const expanded = await expandApp(app, tree.root, { tree });
    expect(expanded.project.commands.generate).toEqual({
      executable: 'bun',
      args: ['run', 'codegen:custom'],
    });
    expect(expanded.project.database?.migrate).toEqual({
      executable: 'bun',
      args: ['run', 'db:release'],
    });
  });

  test('supports per-role and per-part routes: false, explicit static routes, and componentProbes with universalProbes', async () => {
    const publicWeb = createHttpProbe({
      id: 'public-web',
      url: 'https://example.com/',
      expectedStatus: 200,
      phase: 'public',
    });
    const apiPublic = createHttpProbe({
      id: 'api-public',
      url: 'https://api.example.com/health',
      expectedStatus: 200,
      phase: 'public',
    });
    const app = defineApp({
      id: 'portal',
      roles: {
        api: bunApi({
          dir: 'packages/api',
          routes: false,
          componentProbes: ['api-public'],
        }),
      },
      parts: {
        app: {
          dir: 'packages/app',
          targetId: 'web',
          outputs: ['packages/app/dist'],
          serving: { root: 'packages/app/dist' },
          routes: [{ id: 'web-static', pathPrefix: '/' }],
          componentProbes: ['public-web'],
        },
      },
      probes: [publicWeb, apiPublic],
      universalProbes: ['api-readiness'],
    });
    const tree = sampleTree();
    const expanded = await expandApp(app, tree.root, { tree });
    expect(
      expanded.project.runtimeManifest?.routes.map((r) => [r.id, r.targetId]),
    ).toEqual([['web-static', 'web']]);
    expect(expanded.componentGraph.universalProbes).toEqual(['api-readiness']);
    expect(expanded.componentGraph.components.map((c) => [c.id, c.probes])).toEqual([
      ['api', ['api-public']],
      ['app', ['public-web']],
    ]);

    /* part.routes: false suppresses static part route too. */
    const noStaticRoute = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      parts: {
        app: {
          dir: 'packages/app',
          targetId: 'web',
          outputs: ['packages/app/dist'],
          serving: { root: 'packages/app/dist' },
          routes: false,
        },
      },
    });
    const expandedNoStatic = await expandApp(noStaticRoute, tree.root, { tree });
    expect(expandedNoStatic.project.runtimeManifest?.routes.map((r) => r.id)).toEqual([
      'api',
    ]);
  });

  test('enforces fail-closed refusals for invalid environments, routes conflicts, missing serving, and role overrides', async () => {
    /* Non-production multi-env requires explicit -e. */
    const noProd = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      environments: { stage: {}, canary: {} },
    });
    const tree = sampleTree();
    await expect(expandApp(noProd, tree.root, { tree })).rejects.toThrow(
      'app-environment-required',
    );
    const singleNoProd = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      environments: { stage: {} },
    });
    expect(
      resolveReleaseObservationIdentity(
        (await expandApp(singleNoProd, tree.root, { tree })).project,
      )?.environment,
    ).toBe('stage');

    /* Part targetId/routes without serving fails closed. */
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api' }) },
        parts: { app: { dir: 'packages/app', targetId: 'web' } },
      }),
    ).toThrow('app-part-serving-required');

    /* Base targetId with per-env serving passes when every declared env supplies serving. */
    const baseTargetPerEnvServing = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      parts: { app: { dir: 'packages/app', targetId: 'web' } },
      environments: {
        production: {
          parts: {
            app: {
              outputs: ['packages/app/dist/production'],
              serving: { root: 'packages/app/dist/production' },
            },
          },
        },
        stage: {
          parts: {
            app: {
              outputs: ['packages/app/dist/stage'],
              serving: { root: 'packages/app/dist/stage' },
            },
          },
        },
      },
    });
    expect(baseTargetPerEnvServing.id).toBe('portal');

    /* routing: 'external' + explicit role routes fails closed eagerly even without placements. */
    expect(() =>
      defineApp({
        id: 'portal',
        roles: {
          api: bunApi({
            dir: 'packages/api',
            routes: [{ id: 'api', pathPrefix: '/' }],
          }),
        },
        routing: 'external',
      }),
    ).toThrow('app-routes-disabled-conflict');

    /* Preset-incompatible env role override (health on bunWorker) fails closed eagerly. */
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { worker: bunWorker({ dir: 'packages/worker' }) },
        environments: {
          stage: { roles: { worker: { health: '/health' } } },
        },
      }),
    ).toThrow();

    /* Unknown role or part override fails closed eagerly. */
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api' }) },
        environments: { stage: { roles: { missing: { unit: 'x.service' } } } },
      }),
    ).toThrow('app-environment-role-unknown');

    /* refuseRolePort reports the base role's preset name AND custom portEnvironmentName for port inside environments[env].roles. */
    const roleOverrideWithPort: Parameters<
      typeof defineApp
    >[0]['roles']['api'] extends object
      ? Record<string, unknown>
      : never = { port: 3000 };
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api', portEnvironmentName: 'API_PORT' }) },
        environments: {
          stage: { roles: { api: roleOverrideWithPort } },
        },
      }),
    ).toThrow(/bunApi names port 3000.*API_PORT/);

    /* role.routes: false + tls, part.routes: false + tls, routing: external + part.routes, non-root static pathPrefix, unknown part override, duplicate probe ids, single-app componentProbes. */
    const tls: RouteTlsDeclaration = {
      owner: 'external',
      certificateFile: '/etc/tls/a.crt',
      keyFile: '/etc/tls/a.key',
    };
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api', routes: false, tls }) },
      }),
    ).toThrow('app-routes-disabled-conflict');
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api' }) },
        parts: {
          app: {
            dir: 'packages/app',
            outputs: ['packages/app/dist'],
            serving: { root: 'packages/app/dist' },
            routes: false,
            tls,
          },
        },
      }),
    ).toThrow('app-routes-disabled-conflict');
    expect(() =>
      defineApp({
        id: 'portal',
        routing: 'external',
        roles: { api: bunApi({ dir: 'packages/api' }) },
        parts: {
          app: {
            dir: 'packages/app',
            outputs: ['packages/app/dist'],
            serving: { root: 'packages/app/dist' },
            routes: [{ id: 'web', pathPrefix: '/' }],
          },
        },
      }),
    ).toThrow('app-routes-disabled-conflict');
    expect(() =>
      Reflect.apply(defineApp, undefined, [
        {
          id: 'portal',
          roles: { api: bunApi({ dir: 'packages/api' }) },
          parts: {
            app: {
              dir: 'packages/app',
              outputs: ['packages/app/dist'],
              serving: { root: 'packages/app/dist' },
              routes: [{ id: 'web', pathPrefix: '/app/' }],
            },
          },
        },
      ]),
    ).toThrow();
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api' }) },
        environments: { stage: { parts: { missing: { outputs: ['dist'] } } } },
      }),
    ).toThrow('app-environment-part-unknown');
    const dupProbe = createHttpProbe({
      id: 'dup',
      url: 'https://example.com/',
      expectedStatus: 200,
      phase: 'public',
    });
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api' }) },
        probes: [dupProbe, dupProbe],
      }),
    ).toThrow('app-probe-duplicate-id');
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api', probes: [dupProbe, dupProbe] }) },
      }),
    ).toThrow('app-probe-duplicate-id');
    await expect(
      expandApp(
        defineApp({
          id: 'portal',
          roles: {
            portal: bunWorker({ dir: '.', componentProbes: ['dup'] }),
          },
        }),
        tree.root,
        { tree },
      ),
    ).rejects.toThrow('app-single-role-unsupported');

    /* Base-level contradiction (both availabilityMeasurement & availabilityMeasurementNotApplicable) fails even when every env overrides one. */
    const availSpec = httpAvailabilityMeasurement({
      probeId: 'api-readiness',
      sampleIntervalMs: 1_000,
      preWindowMs: 2_000,
      postWindowMs: 2_000,
      timeoutMs: 60_000,
      requestTimeoutMs: 500,
      targets: [{ id: 'api', url: 'https://api.example.com/health' }],
    });
    expect(() =>
      defineApp({
        id: 'portal',
        roles: { api: bunApi({ dir: 'packages/api' }) },
        availabilityMeasurement: availSpec,
        availabilityMeasurementNotApplicable: 'contradiction',
        environments: {
          production: { availabilityMeasurement: availSpec },
          stage: { availabilityMeasurementNotApplicable: 'private' },
        },
      }),
    ).toThrow(
      'cannot declare both availabilityMeasurement and availabilityMeasurementNotApplicable',
    );

    /* Cross-level availabilityMeasurement overrides both directions. */
    const availOverride = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      availabilityMeasurement: availSpec,
      environments: {
        production: {},
        stage: {
          availabilityMeasurementNotApplicable: 'Stage sits behind private tunnel',
        },
      },
    });
    const expandedStage = await expandApp(availOverride, tree.root, {
      environment: 'stage',
      tree,
    });
    expect(expandedStage.project.availabilityMeasurement).toBeUndefined();
    expect(expandedStage.project.availabilityMeasurementNotApplicable).toBe(
      'Stage sits behind private tunnel',
    );
    const reverseAvailOverride = defineApp({
      id: 'portal',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      availabilityMeasurementNotApplicable: 'Private by default',
      environments: {
        production: { availabilityMeasurement: availSpec },
        stage: {},
      },
    });
    const expandedProdAvail = await expandApp(reverseAvailOverride, tree.root, {
      environment: 'production',
      tree,
    });
    expect(expandedProdAvail.project.availabilityMeasurement).toEqual(availSpec);
    expect(
      expandedProdAvail.project.availabilityMeasurementNotApplicable,
    ).toBeUndefined();

    /* Telegram bot role override replaces apiRoot with apiRootEnv and preserves non-default base role fields on expand. */
    const botApp = defineApp({
      id: 'portal',
      roles: {
        api: bunApi({
          dir: 'packages/api',
          portEnvironmentName: 'API_PORT',
          health: '/ready',
        }),
        bot: telegramBot({
          dir: 'packages/worker',
          apiRoot: 'https://api.telegram.org',
        }),
      },
      environments: {
        production: {},
        stage: {
          roles: {
            api: { env: { STAGE_ONLY: '1' } },
            bot: { apiRootEnv: 'STAGE_TG_API' },
          },
        },
      },
    });
    const expandedBotStage = await expandApp(botApp, tree.root, {
      environment: 'stage',
      tree,
    });
    expect(expandedBotStage.project.environmentNames?.ports).toContain('API_PORT');
    const botProbe = expandedBotStage.project.probes.find(
      (p) => p.id === 'bot-readiness',
    );
    expect(botProbe).toBeDefined();
    await expect(
      botProbe?.verify({
        project: {
          ...expandedBotStage.project,
          productRelease: undefined,
          repositoryRoot: '/srv/portal-primary-stage/repo.git',
          deploymentReaders: [],
          environmentFile: '/etc/portal/stage.env',
        },
        sha: '1'.repeat(40),
        releaseRoot: '/srv/portal-primary-stage/releases/1',
        stateRoot: '/srv/portal-primary-stage/state',
        environment: { BOT_TOKEN: 'secret-token' },
        processBindings: {},
      }),
    ).rejects.toThrow('STAGE_TG_API');
    expect(
      expandedBotStage.declaration.roles.find((r) => r.id === 'api')?.environment,
    ).toEqual({ STAGE_ONLY: '1' });
  });
});
