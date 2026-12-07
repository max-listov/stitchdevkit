import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { pm2Launch } from '../src/adapters/pm2-launch.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { inspectManagedApplicationFirstHost } from '../src/managed-application/managed-application-first-host.ts';
import {
  adoptManagedApplicationRelease,
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import {
  bunApiRole,
  nextAppRole,
  telegramBotRole,
} from '../src/managed-application/role-presets.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';

const tempRoot = temporaryRoots();
const SCRIPTS = { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' };
const PM2: Extract<
  DefineManagedApplicationReleaseInput['application']['runtime'],
  { mode: 'pm2' }
> = { mode: 'pm2', runtimeRoot: '/srv/shop', environmentFile: '/etc/shop/prod.env' };
const SYSTEMD: Extract<
  DefineManagedApplicationReleaseInput['application']['runtime'],
  { mode: 'systemd' }
> = {
  mode: 'systemd',
  runtimeRoot: '/srv/shop',
  environmentFile: '/etc/shop/prod.env',
  launcher: '/usr/local/bin/bun',
  user: 'shop',
  group: 'shop',
};

function defineApp(
  app: Partial<DefineManagedApplicationReleaseInput['application']> &
    Pick<DefineManagedApplicationReleaseInput['application'], 'id' | 'runtime'>,
) {
  return defineManagedApplicationRelease({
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
  test('two-process Bun API + Next.js app works in PM2 without ecosystem.config.cjs and in systemd with After=', async () => {
    const pm2 = defineApp({
      id: 'shop',
      runtime: PM2,
      roles: [
        bunApiRole({
          id: 'backend',
          dir: 'apps/backend',
          port: 4_001,
          portEnvironmentName: 'API_PORT',
          interpreter: '/usr/local/bin/bun',
          args: ['--smol'],
          environment: { NODE_ENV: 'production' },
        }),
        nextAppRole({
          id: 'frontend',
          dir: 'apps/frontend',
          port: 3_001,
          portEnvironmentName: 'PORT',
          mode: 'pm2',
          interpreter: '/usr/bin/node',
          dependsOn: ['backend'],
        }),
      ],
    });
    const byName = new Map(pm2.project.processes.map((p) => [p.name, p]));
    expect(byName.get('shop-backend')).toMatchObject({
      cwd: 'apps/backend',
      executable: 'apps/backend/dist/index.js',
      outputs: ['apps/backend/dist'],
      portEnv: ['API_PORT'],
      interpreter: '/usr/local/bin/bun',
      args: ['--smol'],
      environment: { NODE_ENV: 'production' },
    });
    expect(byName.get('shop-frontend')).toMatchObject({
      cwd: 'apps/frontend',
      executable: 'apps/frontend/node_modules/.bin/next',
      args: ['start'],
      outputs: ['apps/frontend/.next'],
      portEnv: ['PORT'],
      interpreter: '/usr/bin/node',
      dependsOn: ['shop-backend'],
      runtimeStatePaths: [
        'apps/frontend/.next/cache',
        'apps/frontend/.next/server/route-cache',
      ],
      stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] },
      stopTimeoutMs: 40_000,
    });
    expect(pm2.project.availabilityMeasurementNotApplicable).toBeUndefined();
    expect(pm2.componentGraph.universalProbes).toEqual([
      'backend-readiness',
      'frontend-readiness',
    ]);
    const gen = createRuntimeGeneration(
      {
        project: pm2.project,
        sha: 'a'.repeat(40),
        releaseRoot: '/srv/shop/releases/a',
        currentLink: '/srv/shop/current',
        stateRoot: '/srv/shop/state',
      },
      'shop-frontend',
    );
    expect(pm2Launch(gen.boot)).toEqual({
      script: '/usr/bin/node',
      args: ['/srv/shop/releases/a/apps/frontend/node_modules/.bin/next', 'start'],
      interpreter: 'none',
      interpreterArgs: [],
    });
    const standaloneNext = nextAppRole({
      id: 'frontend',
      dir: 'apps/frontend',
      port: 3_001,
      portEnvironmentName: 'PORT',
      mode: 'pm2',
      standalone: true,
    });
    expect(standaloneNext.entrypoint).toBe('apps/frontend/.next/standalone/server.js');
    expect(standaloneNext.args).toBeUndefined();
    expect(() =>
      defineReleaseDeployConfig({
        project: pm2.project,
        projectRoot: '/srv/checkout',
        artifactRoot: '/srv/checkout/.release-artifacts',
        runnerEntrypoint: '/srv/checkout/scripts/release/runner.ts',
        componentGraph: pm2.componentGraph,
      }),
    ).not.toThrow();
    const hostCheck = await inspectManagedApplicationFirstHost({
      release: pm2,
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

    const sysd = defineApp({
      id: 'shop',
      runtime: SYSTEMD,
      roles: [
        bunApiRole({
          id: 'backend',
          dir: 'apps/backend',
          port: 4_001,
          portEnvironmentName: 'API_PORT',
          unit: 'shop-backend.service',
        }),
        nextAppRole({
          id: 'frontend',
          dir: 'apps/frontend',
          port: 3_001,
          portEnvironmentName: 'PORT',
          mode: 'systemd',
          unit: 'shop-frontend.service',
          interpreter: '/usr/bin/node',
          dependsOn: ['backend'],
        }),
      ],
    });
    expect(
      sysd.project.processes.find((p) => p.name === 'shop-frontend')?.stopExitPolicy,
    ).toBeUndefined();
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
      adoptManagedApplicationRelease({ release: pm2, projectRoot: repoRoot }),
    ).rejects.toThrow('Managed application runtime package script is missing: test');
    await writeJson(path.join(repoRoot, 'apps/frontend/package.json'), {
      scripts: okScripts,
    });
    expect(
      (await adoptManagedApplicationRelease({ release: pm2, projectRoot: repoRoot }))
        .applicationId,
    ).toBe('shop');
  });

  test('selective componentGraph isolates frontend, backend and shared parts with positive and negative controls', () => {
    const rel = defineApp({
      id: 'shop',
      runtime: PM2,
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
          port: 4_001,
          portEnvironmentName: 'API_PORT',
          componentDependencies: ['shared'],
        }),
        nextAppRole({
          id: 'frontend',
          dir: 'apps/frontend',
          port: 3_001,
          portEnvironmentName: 'PORT',
          mode: 'pm2',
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

  test('refuses port args, systemd stopExitPolicy, mixed boundaries and invalid telegramBotRole', () => {
    expect(() =>
      nextAppRole({
        id: 'frontend',
        dir: 'apps/frontend',
        port: 3_000,
        args: ['-p', '3000'],
      }),
    ).toThrow('cannot pass port arguments');
    expect(() =>
      nextAppRole({
        id: 'frontend',
        dir: 'apps/frontend',
        port: 3_000,
        mode: 'systemd',
        stopExitPolicy: { kind: 'signal-exit-code', codes: [143] },
      }),
    ).toThrow('cannot declare stopExitPolicy under systemd');
    expect(() =>
      defineApp({
        id: 'bad',
        runtime: SYSTEMD,
        roles: [
          nextAppRole({
            id: 'frontend',
            dir: 'apps/frontend',
            port: 3_000,
            mode: 'pm2',
            unit: 'bad-frontend.service',
          }),
        ],
      }),
    ).toThrow('declares stopExitPolicy');
    expect(() =>
      defineApp({
        id: 'mixed',
        entrypoint: 'apps/backend/dist/index.js',
        inputs: ['apps/**'],
        outputs: ['apps/backend/dist', 'apps/frontend/.next'],
        runtime: PM2,
        roles: [
          bunApiRole({ id: 'backend', dir: 'apps/backend', port: 4_000 }),
          { id: 'worker', entrypoint: 'apps/frontend/.next/worker.js' },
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

  test('standalone telegramBotRole wires createTelegramProbe in PM2 and systemd with availabilityMeasurementNotApplicable', () => {
    const pm2Bot = telegramBotRole({
      id: 'bot',
      tokenEnv: 'BOT_TOKEN',
      apiRootEnv: 'TELEGRAM_API_ROOT',
      mode: 'pm2',
    });
    expect(pm2Bot.readiness).toBeUndefined();
    const pm2 = defineApp({ id: 'echo-bot', runtime: PM2, roles: [pm2Bot] });
    expect(pm2.project.probes.map((p) => p.id)).toEqual(['bot-readiness']);
    expect(pm2.project.managedApplicationRuntime?.readinessProbeId).toBe('bot-readiness');
    expect(pm2.project.availabilityMeasurementNotApplicable).toBeDefined();
    expect(pm2.project.processes[0]?.stopExitPolicy).toEqual({
      kind: 'signal-exit-code',
      codes: [130, 143],
    });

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
          mode: 'systemd',
          unit: 'echo-bot.service',
        }),
      ],
    });
    expect(sysd.project.processes[0]?.stopExitPolicy).toBeUndefined();
    expect(sysd.project.probes.map((p) => p.id)).toEqual(['bot-readiness']);
    expect(sysd.project.availabilityMeasurementNotApplicable).toBeDefined();

    const withState = defineApp({
      id: 'echo-bot',
      stateExporter: 'stitchkit-application-snapshot/v1',
      runtime: PM2,
      roles: [
        telegramBotRole({
          id: 'bot',
          tokenEnv: 'BOT_TOKEN',
          apiRootEnv: 'TELEGRAM_API_ROOT',
          readiness: { kind: 'application-state', timeoutMs: 10_000 },
        }),
      ],
    });
    expect(withState.project.probes.map((p) => p.id)).toEqual([
      'bot-readiness',
      'bot-telegram',
    ]);

    const botWithServedStaticPart = defineApp({
      id: 'echo-bot',
      runtime: PM2,
      parts: [
        {
          id: 'landing',
          inputs: ['apps/landing/**'],
          outputs: ['apps/landing/dist'],
          scripts: { build: 'build:landing' },
          serving: { root: 'apps/landing/dist' },
        },
      ],
      roles: [pm2Bot],
    });
    expect(
      botWithServedStaticPart.project.availabilityMeasurementNotApplicable,
    ).toBeUndefined();

    const botWithUnservedLibraryPart = defineApp({
      id: 'echo-bot',
      runtime: PM2,
      parts: [
        {
          id: 'shared',
          inputs: ['packages/shared/**'],
          outputs: ['packages/shared/dist'],
          scripts: { build: 'build:shared' },
        },
      ],
      roles: [pm2Bot],
    });
    expect(
      botWithUnservedLibraryPart.project.availabilityMeasurementNotApplicable,
    ).toBeDefined();
  });
});
