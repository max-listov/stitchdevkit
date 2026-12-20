import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { bunApi, defineApp, nextApp, prisma } from '../src/app/define-app.ts';
import { devStandFromApp } from '../src/dev-stand/from-app.ts';

const tempRoot = temporaryRoots();

describe('devStandFromApp Prisma generation job injection', () => {
  test('injects one-shot prisma-generate job before runtime roles when migrate: prisma() is declared', async () => {
    const root = await tempRoot('dev-stand-prisma-');
    const stateRoot = path.join(root, 'state');
    const policyDir = path.join(root, 'policy');
    await mkdir(path.join(root, 'packages/backend'), { recursive: true });
    await mkdir(path.join(root, 'packages/web'), { recursive: true });
    await writeFile(
      path.join(root, 'packages/backend/package.json'),
      JSON.stringify({ name: '@demo/backend' }),
      'utf8',
    );
    await writeFile(
      path.join(root, 'packages/web/package.json'),
      JSON.stringify({ name: '@demo/web' }),
      'utf8',
    );

    const app = defineApp({
      id: 'demo-prisma-app',
      migrate: prisma({
        dir: 'packages/db',
        schema: 'packages/db/schema.prisma',
      }),
      roles: {
        api: bunApi({
          dir: 'packages/backend',
          health: '/api/health',
        }),
        web: nextApp({
          dir: 'packages/web',
          health: '/login',
          dev: { after: ['api'] },
        }),
      },
    });

    const linux = await devStandFromApp({
      candidate: app,
      projectRoot: root,
      stateRoot,
      policyDir,
      persistReservations: false,
      platform: 'linux',
    });
    const mac = await devStandFromApp({
      candidate: app,
      projectRoot: root,
      stateRoot,
      policyDir,
      persistReservations: false,
      platform: 'darwin',
    });

    for (const derived of [linux, mac]) {
      const gen = derived.declaration.roles.find((r) => r.id === 'prisma-generate');
      expect(gen).toBeDefined();
      expect(gen?.job?.timeoutMs).toBe(120_000);
      expect(gen?.memoryPause?.mode).toBe('keep');
      expect(gen?.command).toEqual({
        executable: 'bun',
        args: [
          'x',
          '--no-install',
          'devkit',
          'prisma',
          'generate',
          '--schema',
          'packages/db/schema.prisma',
        ],
      });

      const api = derived.declaration.roles.find((r) => r.id === 'api');
      const web = derived.declaration.roles.find((r) => r.id === 'web');
      expect(api?.dependsOn).toEqual([{ role: 'prisma-generate' }]);
      expect(web?.dependsOn).toEqual([{ role: 'prisma-generate' }, { role: 'api' }]);
    }
  });

  test('omits prisma-generate when app declares no migrate and preserves single-role unit name when migrate is present', async () => {
    const root = await tempRoot('dev-stand-no-prisma-');
    const stateRoot = path.join(root, 'state');
    const policyDir = path.join(root, 'policy');

    const plain = defineApp({
      id: 'plain-app',
      roles: {
        'plain-app': bunApi({ dir: '.', health: '/health' }),
      },
    });
    const derivedPlain = await devStandFromApp({
      candidate: plain,
      projectRoot: root,
      stateRoot,
      policyDir,
      persistReservations: false,
      platform: 'linux',
    });
    expect(derivedPlain.declaration.roles.map((r) => r.id)).toEqual(['plain-app']);

    const singleWithPrisma = defineApp({
      id: 'single-prisma',
      migrate: prisma(),
      roles: {
        'single-prisma': bunApi({ dir: '.', health: '/health' }),
      },
    });
    const derivedSingle = await devStandFromApp({
      candidate: singleWithPrisma,
      projectRoot: root,
      stateRoot,
      policyDir,
      persistReservations: false,
      platform: 'linux',
    });
    expect(derivedSingle.declaration.roles.map((r) => r.id)).toEqual([
      'prisma-generate',
      'single-prisma',
    ]);
    const mainRole = derivedSingle.declaration.roles.find(
      (r) => r.id === 'single-prisma',
    );
    expect(mainRole?.unit).toBe('single-prisma-dev.service');
    expect(mainRole?.dependsOn).toEqual([{ role: 'prisma-generate' }]);
  });
});
