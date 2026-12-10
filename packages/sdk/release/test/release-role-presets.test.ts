import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { adoptManagedApplicationRelease } from '../src/managed-application/managed-application-adopt.ts';
import { inspectManagedApplicationFirstHost } from '../src/managed-application/managed-application-first-host.ts';
import {
  bunApiRole,
  nextAppRole,
  telegramBotRole,
} from '../src/managed-application/role-presets.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();
const SCRIPTS = { check: 'check', test: 'test', lifecycle: 'lifecycle' };
const SYSTEMD: BoundManagedApplicationReleaseInput['application']['runtime'] = {
  runtimeRoot: '/srv/shop',
  environmentFile: '/etc/shop/prod.env',
  launcher: '/usr/local/bin/bun',
  user: 'shop',
  group: 'shop',
};

function defineApp(
  app: Partial<BoundManagedApplicationReleaseInput['application']> &
    Pick<BoundManagedApplicationReleaseInput['application'], 'id' | 'runtime'>,
) {
  return boundManagedApplicationRelease({
    application: {
      scripts: SCRIPTS,
      resourceBudget: { memoryMb: 512, cpuPercent: 100 },
      ...app,
    },
    project: {
      branch: 'main',
      sshHost: 'release-host.example.invalid',
      stateDirectories: ['data', 'logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
      productRelease: {
        unit: {
          shippingPaths: ['apps', 'packages', 'package.json', 'bun.lock'],
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        },
      },
    },
  });
}

async function writeJson(file: string, data: Record<string, unknown>) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

describe('compositional role presets and multi-component managed releases', () => {
  test('two-process Bun API + Next.js app works in systemd with After=', async () => {
    const sysd = defineApp({
      id: 'shop',
      runtime: SYSTEMD,
      roles: [
        bunApiRole({
          id: 'backend',
          dir: 'apps/backend',
          portEnvironmentName: 'API_PORT',
          unit: 'shop-backend.service',
          interpreter: '/usr/local/bin/bun',
          args: ['--smol'],
          environment: { NODE_ENV: 'production' },
        }),
        nextAppRole({
          id: 'frontend',
          dir: 'apps/frontend',
          portEnvironmentName: 'PORT',
          unit: 'shop-frontend.service',
          interpreter: '/usr/bin/node',
          dependsOn: ['backend'],
        }),
      ],
    });
    const byName = new Map(sysd.project.processes.map((p) => [p.name, p]));
    expect(byName.get('shop-backend')).toMatchObject({
      cwd: 'apps/backend',
      executable: 'apps/backend/dist/index.js',
      outputs: ['apps/backend/dist'],
      portEnv: ['API_PORT'],
      environment: { NODE_ENV: 'production' },
    });
    expect(byName.get('shop-frontend')).toMatchObject({
      cwd: 'apps/frontend',
      executable: 'apps/frontend/node_modules/.bin/next',
      outputs: ['apps/frontend/.next'],
      portEnv: ['PORT'],
      dependsOn: ['shop-backend'],
      runtimeStatePaths: [
        'apps/frontend/.next/cache',
        'apps/frontend/.next/server/route-cache',
      ],
    });
    const sysdBindings = sysd.project.processSupervisor.runtimeBindings;
    expect(sysdBindings?.kind).toBe('systemd');
    if (sysdBindings?.kind !== 'systemd') throw new Error('expected systemd bindings');
    expect(sysdBindings.processes['shop-backend']?.boot).toMatchObject({
      launcher: '/usr/local/bin/bun',
      args: ['--smol'],
    });
    expect(sysdBindings.processes['shop-frontend']?.boot).toMatchObject({
      launcher: '/usr/bin/node',
      args: ['start'],
    });
    expect(sysd.project.availabilityMeasurementNotApplicable).toBeUndefined();
    expect(sysd.componentGraph.universalProbes).toEqual([
      'backend-readiness',
      'frontend-readiness',
    ]);
    const standaloneNext = nextAppRole({
      id: 'frontend',
      dir: 'apps/frontend',
      portEnvironmentName: 'PORT',
      standalone: true,
    });
    expect(standaloneNext.entrypoint).toBe('apps/frontend/.next/standalone/server.js');
    expect(standaloneNext.args).toBeUndefined();
    expect(() =>
      defineReleaseDeployConfig({
        project: sysd.project,
        projectRoot: '/srv/checkout',
        artifactRoot: '/srv/checkout/.release-artifacts',
        runnerEntrypoint: '/srv/checkout/scripts/release/runner.ts',
        componentGraph: sysd.componentGraph,
      }),
    ).not.toThrow();
    const hostCheck = await inspectManagedApplicationFirstHost({
      release: sysd,
      driver: {
        observePath: async (t) => ({
          kind: t.endsWith('.env') || t.endsWith('.json') ? 'file' : 'directory',
          symbolicLink: false,
        }),
        executable: async () => true,
        bareRepository: async () => 'bare',
        gitVersion: async () => 'git version 2.47.0',
        productReleaseRegistry: async () => ({ status: 'ok', publications: 0 }),
      },
    });
    expect(hostCheck.status).toBe('ready');

    const sha = 'b'.repeat(40);
    const unit = createRevisionBoundSystemdUnits({
      project: sysd.project,
      releaseSha: sha,
      issuedPorts: { API_PORT: '4001', PORT: '3001' },
    }).find((u) => u.unit === 'shop-frontend.service');
    expect(unit?.contents).toContain('After=shop-backend.service');
    expect(unit?.contents).toContain(
      `WorkingDirectory=/srv/shop/releases/${sha}/apps/frontend`,
    );
    expect(unit?.contents).toContain('/usr/bin/node');

    const repoRoot = await tempRoot('adopt-per-role-');
    const okScripts = { build: 'true', check: 'true', test: 'true' };
    await writeFile(path.join(repoRoot, 'bun.lock'), '{}\n');
    await writeJson(path.join(repoRoot, 'package.json'), {
      scripts: { ...okScripts, lifecycle: 'true' },
    });
    await writeJson(path.join(repoRoot, 'apps/backend/package.json'), {
      scripts: okScripts,
    });
    await writeJson(path.join(repoRoot, 'apps/frontend/package.json'), {
      scripts: { build: 'true', check: 'true' },
    });
    await expect(
      adoptManagedApplicationRelease({ release: sysd, projectRoot: repoRoot }),
    ).rejects.toThrow('Managed application runtime package script is missing: test');
    await writeJson(path.join(repoRoot, 'apps/frontend/package.json'), {
      scripts: okScripts,
    });
    expect(
      (await adoptManagedApplicationRelease({ release: sysd, projectRoot: repoRoot }))
        .applicationId,
    ).toBe('shop');
  });

  test('selective componentGraph isolates frontend, backend and shared parts with positive and negative controls', () => {
    const rel = defineApp({
      id: 'shop',
      runtime: SYSTEMD,
      parts: [
        {
          id: 'shared',
          inputs: ['packages/shared/**'],
          outputs: ['packages/shared/dist'],
          scripts: { build: 'build:shared' },
        },
      ],
      roles: [
        bunApiRole({
          id: 'backend',
          dir: 'apps/backend',
          unit: 'shop-backend.service',
          portEnvironmentName: 'API_PORT',
          componentDependencies: ['shared'],
        }),
        nextAppRole({
          id: 'frontend',
          dir: 'apps/frontend',
          unit: 'shop-frontend.service',
          portEnvironmentName: 'PORT',
        }),
      ],
    });
    const cmds = rel.project.componentCommands;
    if (!cmds) throw new Error('expected componentCommands');
    const planFor = (changedPaths: string[]) =>
      planComponentRelease({
        graph: rel.componentGraph,
        gateDefinitions: cmds.gates,
        buildDefinitions: cmds.builds,
        changedPaths,
      });

    expect(planFor(['apps/frontend/src/app/page.tsx'])).toMatchObject({
      kind: 'selective',
      components: ['frontend'],
      builds: ['frontend-build'],
      processes: ['shop-frontend'],
      outputs: ['apps/frontend/.next'],
      reusedOutputs: ['apps/backend/dist', 'packages/shared/dist'],
    });
    expect(planFor(['apps/backend/src/routes.ts'])).toMatchObject({
      kind: 'selective',
      components: ['backend'],
      builds: ['backend-build', 'shared-build'],
      processes: ['shop-backend'],
      reusedOutputs: ['apps/frontend/.next', 'packages/shared/dist'],
    });
    expect(planFor(['packages/shared/src/dto.ts'])).toMatchObject({
      kind: 'selective',
      components: ['backend', 'shared'],
      processes: ['shop-backend'],
      reusedOutputs: ['apps/frontend/.next'],
    });
    expect(planFor(['unclassified.txt'])).toMatchObject({
      kind: 'full',
      components: ['backend', 'frontend', 'shared'],
      processes: ['shop-backend', 'shop-frontend'],
    });
  });

  test('refuses port args, mixed boundaries and invalid telegramBotRole', () => {
    expect(() =>
      nextAppRole({
        id: 'frontend',
        dir: 'apps/frontend',
        args: ['-p', '3000'],
      }),
    ).toThrow('cannot pass port arguments');
    expect(() =>
      defineApp({
        id: 'mixed',
        entrypoint: 'apps/backend/dist/index.js',
        inputs: ['apps/**'],
        outputs: ['apps/backend/dist', 'apps/frontend/.next'],
        runtime: SYSTEMD,
        roles: [
          bunApiRole({
            id: 'backend',
            dir: 'apps/backend',
            unit: 'mixed-backend.service',
          }),
          {
            id: 'worker',
            entrypoint: 'apps/frontend/.next/worker.js',
            unit: 'mixed-worker.service',
            readiness: { kind: 'application-state', timeoutMs: 10_000 },
          },
        ],
      }),
    ).toThrow(
      'omits inputs/outputs while sibling roles declare per-role component boundaries',
    );
    expect(() => telegramBotRole({ id: 'bot', tokenEnv: 'BOT_TOKEN' })).toThrow(
      'requires explicit apiRoot or apiRootEnv',
    );
    expect(() =>
      telegramBotRole({
        id: 'bot',
        tokenEnv: 'BOT_TOKEN',
        apiRoot: 'https://bot-api.example.invalid',
        apiRootEnv: 'TELEGRAM_API_ROOT',
      }),
    ).toThrow('accepts apiRoot or apiRootEnv, not both');
  });

  test('standalone telegramBotRole wires createTelegramProbe under systemd with availabilityMeasurementNotApplicable', () => {
    const sysd = defineApp({
      id: 'echo-bot',
      runtime: {
        ...SYSTEMD,
        unit: 'echo-bot.service',
        probe: { kind: 'application-state', timeoutMs: 30_000 },
      },
      roles: [
        telegramBotRole({
          id: 'bot',
          tokenEnv: 'BOT_TOKEN',
          apiRoot: 'https://bot-api.example.invalid',
          unit: 'echo-bot.service',
        }),
      ],
    });
    expect(sysd.project.probes.map((p) => p.id)).toEqual(['bot-readiness']);
    expect(sysd.project.managedApplicationRuntime?.readinessProbeId).toBe(
      'bot-readiness',
    );
    expect(sysd.project.availabilityMeasurementNotApplicable).toBeDefined();

    const withState = defineApp({
      id: 'echo-bot',
      stateExporter: 'stitchkit-application-snapshot/v1',
      runtime: SYSTEMD,
      roles: [
        telegramBotRole({
          id: 'bot',
          tokenEnv: 'BOT_TOKEN',
          apiRootEnv: 'TELEGRAM_API_ROOT',
          unit: 'echo-bot.service',
          readiness: { kind: 'application-state', timeoutMs: 10_000 },
        }),
      ],
    });
    expect(withState.project.probes.map((p) => p.id)).toEqual([
      'bot-readiness',
      'bot-telegram',
    ]);

    const botRole = telegramBotRole({
      id: 'bot',
      tokenEnv: 'BOT_TOKEN',
      apiRootEnv: 'TELEGRAM_API_ROOT',
      unit: 'echo-bot.service',
    });
    const botWithServedStaticPart = defineApp({
      id: 'echo-bot',
      runtime: SYSTEMD,
      parts: [
        {
          id: 'landing',
          inputs: ['apps/landing/**'],
          outputs: ['apps/landing/dist'],
          scripts: { build: 'build:landing' },
          serving: { root: 'apps/landing/dist' },
        },
      ],
      roles: [botRole],
    });
    expect(
      botWithServedStaticPart.project.availabilityMeasurementNotApplicable,
    ).toBeUndefined();

    const botWithUnservedLibraryPart = defineApp({
      id: 'echo-bot',
      runtime: SYSTEMD,
      parts: [
        {
          id: 'shared',
          inputs: ['packages/shared/**'],
          outputs: ['packages/shared/dist'],
          scripts: { build: 'build:shared' },
        },
      ],
      roles: [botRole],
    });
    expect(
      botWithUnservedLibraryPart.project.availabilityMeasurementNotApplicable,
    ).toBeDefined();
  });
});
