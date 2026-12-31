import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  bunApi,
  bunWorker,
  defineApp,
  nextApp,
  telegramBot,
} from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { TRAFFIC_SWITCH_DEFAULT_PAUSE_MS } from '../src/contract/single-instance.ts';
import { ReleaseSummaryPolicySchema } from '../src/release/changelog-summary.ts';
import { buildReleaseExplain } from '../src/release/project-explain.ts';

const tempRoot = temporaryRoots();

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** A workspace with an API, a web front and a worker, each placed by the passport in production. */
async function workspace(): Promise<string> {
  const root = await tempRoot('single-instance-app-');
  await writeFile(path.join(root, 'bun.lock'), '{}\n');
  await writeJson(path.join(root, 'package.json'), {
    name: 'shop',
    version: '2026.12.17.1',
    private: true,
    workspaces: ['apps/*'],
    scripts: { check: 'true', test: 'true' },
  });
  for (const dir of ['api', 'web', 'worker'])
    await writeJson(path.join(root, 'apps', dir, 'package.json'), {
      name: `@shop/${dir}`,
      scripts: { build: 'true' },
    });
  await writeJson(path.join(root, '.passport.json'), {
    schemaVersion: 1,
    identity: { project: 'shop', repositoryId: 'example/shop' },
    domain: {
      sites: [
        { domain: 'api.example.com', environment: 'production', target: 'api' },
        { domain: 'shop.example.com', environment: 'production', target: 'web' },
      ],
    },
  });
  return root;
}

/** A single package whose one role carries the application's name. */
async function singlePackage(): Promise<string> {
  const root = await tempRoot('single-instance-bot-');
  await writeFile(path.join(root, 'bun.lock'), '{}\n');
  await writeJson(path.join(root, 'package.json'), {
    name: 'relay',
    version: '2026.12.17.1',
    private: true,
    scripts: { check: 'true', test: 'true', build: 'true' },
  });
  await writeJson(path.join(root, '.passport.json'), {
    schemaVersion: 1,
    identity: { project: 'relay', repositoryId: 'example/relay' },
  });
  return root;
}

async function explained(app: ReturnType<typeof defineApp>, root: string) {
  const expanded = await expandApp(app, root);
  return {
    expanded,
    explain: buildReleaseExplain({
      project: expanded.project,
      componentGraph: expanded.componentGraph,
    }),
  };
}

describe('a short declaration pauses a role that cannot run beside itself', () => {
  test('an API holding an exclusive resource under zero-downtime is paused at the switch and restarted in place', async () => {
    const root = await workspace();
    const { expanded, explain } = await explained(
      defineApp({
        id: 'shop',
        processActivation: 'zero-downtime',
        roles: {
          api: bunApi({
            dir: 'apps/api',
            exclusiveResource: 'bot-polling:shop',
            singleInstance: { maxPauseMs: 20_000 },
          }),
          web: nextApp({ dir: 'apps/web' }),
        },
      }),
      root,
    );
    const api = expanded.project.processes.find((one) => one.name === 'shop-api');
    expect(api?.exclusiveResource).toBe('bot-polling:shop');
    expect(api?.singleInstance).toEqual({ maxPauseMs: 20_000 });
    expect(explain.roles.find((role) => role.id === 'api')).toMatchObject({
      singleInstance: { maxPauseMs: 20_000 },
      exclusiveResource: 'bot-polling:shop',
    });
    expect(explain.trafficSwitching?.strategy).toBe('zero-downtime');
    expect(explain.trafficSwitching?.roles).toEqual([
      {
        process: 'shop-api',
        singleInstance: true,
        mode: 'pause',
        maxPauseMs: 20_000,
      },
      { process: 'shop-web', singleInstance: false, mode: 'overlap' },
    ]);
    expect(explain.trafficSwitching?.refusal).toBeNull();

    /* `true` takes the switch's default pause. */
    const bare = await explained(
      defineApp({
        id: 'shop',
        processActivation: 'zero-downtime',
        roles: {
          api: bunApi({
            dir: 'apps/api',
            exclusiveResource: 'bot-polling:shop',
            singleInstance: true,
          }),
        },
      }),
      root,
    );
    expect(bare.explain.trafficSwitching?.roles).toEqual([
      {
        process: 'shop-api',
        singleInstance: true,
        mode: 'pause',
        maxPauseMs: TRAFFIC_SWITCH_DEFAULT_PAUSE_MS,
      },
    ]);
  });

  test('without singleInstance the resource is refused under zero-downtime and the role overlaps without it', async () => {
    const root = await workspace();
    await expect(
      expandApp(
        defineApp({
          id: 'shop',
          processActivation: 'zero-downtime',
          roles: {
            api: bunApi({ dir: 'apps/api', exclusiveResource: 'bot-polling:shop' }),
          },
        }),
        root,
      ),
    ).rejects.toThrow(
      /holds the exclusive resource bot-polling:shop: .* Declare singleInstance on its role/,
    );

    const { expanded, explain } = await explained(
      defineApp({
        id: 'shop',
        processActivation: 'zero-downtime',
        roles: { api: bunApi({ dir: 'apps/api' }) },
      }),
      root,
    );
    expect(
      expanded.project.processes.find((one) => one.name === 'shop-api')?.singleInstance,
    ).toBeUndefined();
    expect(explain.trafficSwitching?.roles).toEqual([
      { process: 'shop-api', singleInstance: false, mode: 'overlap' },
    ]);
    expect(() =>
      bunApi({ dir: 'apps/api', singleInstance: { maxPauseMs: 0 } }),
    ).toThrow();
  });

  test('every preset, an environment override and the single-role shorthand carry singleInstance to the process', async () => {
    const root = await workspace();
    const { expanded } = await explained(
      defineApp({
        id: 'shop',
        roles: {
          api: bunApi({ dir: 'apps/api' }),
          worker: bunWorker({
            dir: 'apps/worker',
            exclusiveResource: 'queue-lock:shop',
            singleInstance: true,
          }),
        },
        environments: {
          production: {
            processActivation: 'zero-downtime',
            roles: {
              api: {
                exclusiveResource: 'bot-polling:shop',
                singleInstance: { maxPauseMs: 12_000 },
              },
            },
          },
        },
      }),
      root,
    );
    expect(
      expanded.project.processes.map((one) => [one.name, one.singleInstance ?? null]),
    ).toEqual([
      ['shop-api', { maxPauseMs: 12_000 }],
      ['shop-worker', true],
    ]);

    const bot = await expandApp(
      defineApp({
        id: 'relay',
        roles: {
          relay: telegramBot({
            apiRoot: 'https://bot-api.example.com',
            singleInstance: true,
          }),
        },
      }),
      await singlePackage(),
    );
    expect(bot.declaration.singleInstance).toBe(true);
    expect(bot.project.processes.map((one) => one.singleInstance)).toEqual([true]);
  });
});

describe('a short declaration states its changelog summary policy', () => {
  test('summaryPolicy reaches the product release unit and explain, and is absent when not declared', async () => {
    const root = await workspace();
    for (const summaryPolicy of ReleaseSummaryPolicySchema.options) {
      const { expanded, explain } = await explained(
        defineApp({
          id: 'shop',
          summaryPolicy,
          roles: { api: bunApi({ dir: 'apps/api' }) },
        }),
        root,
      );
      expect(expanded.project.productRelease?.unit.summaryPolicy).toBe(summaryPolicy);
      expect(explain).toMatchObject({ productRelease: { unit: { summaryPolicy } } });
    }

    const { expanded } = await explained(
      defineApp({ id: 'shop', roles: { api: bunApi({ dir: 'apps/api' }) } }),
      root,
    );
    expect(expanded.project.productRelease?.unit).not.toHaveProperty('summaryPolicy');
    expect(() =>
      Reflect.apply(defineApp, undefined, [
        { id: 'shop', summaryPolicy: 'sometimes', roles: { api: bunApi() } },
      ]),
    ).toThrow(/summaryPolicy/);
  });
});
