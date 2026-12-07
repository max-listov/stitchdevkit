import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import {
  checkOutsideQueueForDevStand,
  syncReleaseMemoryForDevStand,
} from '../src/dev-stand/policy-sync.ts';
import { NODE_POLICY_HISTORY_DIRECTORY } from '../src/node/policy/policy.ts';
import {
  RELEASE_MEMORY_FILE,
  ReleaseMemoryFileSchema,
} from '../src/node/policy/release-memory-contract.ts';
import { OUTSIDE_QUEUE_POLICY_FILE } from '../src/run/outside-queue.ts';
import {
  expectRefusalCode,
  makeSampleDeclaration,
} from './fixtures/dev-stand-launcher-host.ts';

const tempRoot = temporaryRoots();

describe('release-memory.json and outside-queue.json synchronization', () => {
  test('preserves PM2 and unrelated systemd stands, archives history, and handles mode flips (pausable <-> keep)', async () => {
    const root = await tempRoot('dev-stand-policy-');
    const policyDir = path.join(root, 'etc-policy');
    const stateRoot = path.join(root, 'var-lib-state');
    await mkdir(policyDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    const seed = {
      schema: 'release-memory/v1',
      pausePm2: [{ name: 'legacy-pm2-app', reason: 'PM2 dev stand' }],
      keepPm2: [{ name: 'small-pm2-bot', reason: 'always on' }],
      pauseSystemd: [{ unit: 'other-api-dev.service', reason: 'other stand' }],
      systemdSlice: 'dev-stands.slice',
    };
    await writeFile(
      path.join(policyDir, RELEASE_MEMORY_FILE),
      `${JSON.stringify(seed, null, 2)}\n`,
    );

    const declaration = makeSampleDeclaration();
    const firstSync = await syncReleaseMemoryForDevStand({
      action: 'apply',
      declaration,
      policyDir,
      stateRoot,
      explicitSync: true,
      now: () => new Date('2026-12-07T08:00:00.000Z'),
    });
    expect(firstSync.status).toBe('updated');
    expect(firstSync.archivedPath).not.toBeNull();

    const afterApply = ReleaseMemoryFileSchema.parse(
      JSON.parse(await readFile(path.join(policyDir, RELEASE_MEMORY_FILE), 'utf8')),
    );
    expect(afterApply.pausePm2).toEqual(seed.pausePm2);
    expect(afterApply.keepPm2).toEqual(seed.keepPm2);
    expect(afterApply.pauseSystemd?.map((e) => e.unit)).toEqual([
      'other-api-dev.service',
      'demo-app-api-dev.service',
      'demo-app-web-dev.service',
    ]);

    // Flip web role from pausable -> keep
    const flipped = makeSampleDeclaration({
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'API dev watcher' },
        },
        {
          id: 'web',
          command: { executable: 'bun' },
          memoryPause: { mode: 'keep', reason: 'operator inspecting web' },
        },
      ],
    });
    await syncReleaseMemoryForDevStand({
      action: 'apply',
      declaration: flipped,
      policyDir,
      stateRoot,
      explicitSync: true,
      now: () => new Date('2026-12-07T08:01:00.000Z'),
    });

    const afterFlip = ReleaseMemoryFileSchema.parse(
      JSON.parse(await readFile(path.join(policyDir, RELEASE_MEMORY_FILE), 'utf8')),
    );
    expect(afterFlip.pauseSystemd?.map((e) => e.unit)).toEqual([
      'other-api-dev.service',
      'demo-app-api-dev.service',
    ]);
    expect(afterFlip.keepSystemd?.map((e) => e.unit)).toEqual([
      'demo-app-web-dev.service',
    ]);

    const historyFiles = await readdir(
      path.join(stateRoot, NODE_POLICY_HISTORY_DIRECTORY),
    );
    expect(historyFiles.length).toBe(2);
  });

  test('handles totalPausable === 0 on apply/remove, systemdSlice conflicts, PM2 collisions, and unmanaged hosts', async () => {
    const root = await tempRoot('dev-stand-policy-edge-');
    const policyDir = path.join(root, 'etc-policy');
    const stateRoot = path.join(root, 'var-lib-state');
    await mkdir(policyDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });

    // All-keep stand with no existing release-memory.json: skips with warning (or refuses if explicitSync)
    const allKeep = defineDevStand({
      id: 'keep-only',
      roles: [
        {
          id: 'bot',
          command: { executable: 'bun' },
          memoryPause: { mode: 'keep', reason: 'tiny bot' },
        },
      ],
    });
    const skipped = await syncReleaseMemoryForDevStand({
      action: 'apply',
      declaration: allKeep,
      policyDir,
      stateRoot,
      explicitSync: false,
    });
    expect(skipped.status).toBe('skipped');
    expect(await readTextOrNull(path.join(policyDir, RELEASE_MEMORY_FILE))).toBeNull();

    await expectRefusalCode(
      () =>
        syncReleaseMemoryForDevStand({
          action: 'apply',
          declaration: allKeep,
          policyDir,
          stateRoot,
          explicitSync: true,
        }),
      'dev-stand-policy-refused',
    );

    // On remove when totalPausable === 0 while unrelated keepPm2 remains -> fail closed!
    await writeFile(
      path.join(policyDir, RELEASE_MEMORY_FILE),
      `${JSON.stringify(
        {
          schema: 'release-memory/v1',
          keepPm2: [{ name: 'kept-pm2', reason: 'must stay' }],
          pauseSystemd: [{ unit: 'solo-api-dev.service', reason: 'dev' }],
          systemdSlice: 'dev-stands.slice',
        },
        null,
        2,
      )}\n`,
    );
    const solo = defineDevStand({
      id: 'solo',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        syncReleaseMemoryForDevStand({
          action: 'remove',
          declaration: solo,
          policyDir,
          stateRoot,
          explicitSync: false,
        }),
      'dev-stand-policy-refused',
    );

    // Conflicting systemdSlice refused
    const wrongSlice = defineDevStand({
      id: 'other',
      slice: 'custom-dev.slice',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        syncReleaseMemoryForDevStand({
          action: 'apply',
          declaration: wrongSlice,
          policyDir,
          stateRoot,
          explicitSync: false,
        }),
      'dev-stand-policy-refused',
    );

    // Absent policy directory -> skipped on unmanaged host, refused with explicitSync
    const missingPolicyDir = absentPath(root, 'missing-policy-dir');
    const unmanaged = await syncReleaseMemoryForDevStand({
      action: 'apply',
      declaration: solo,
      policyDir: missingPolicyDir,
      stateRoot,
      explicitSync: false,
    });
    expect(unmanaged.status).toBe('skipped');
    await expectRefusalCode(
      () =>
        syncReleaseMemoryForDevStand({
          action: 'apply',
          declaration: solo,
          policyDir: missingPolicyDir,
          stateRoot,
          explicitSync: true,
        }),
      'dev-stand-policy-refused',
    );

    // PM2 name collision refused
    await writeFile(
      path.join(policyDir, RELEASE_MEMORY_FILE),
      `${JSON.stringify(
        {
          schema: 'release-memory/v1',
          pausePm2: [{ name: 'solo-api-dev.service', reason: 'pm2 collision' }],
        },
        null,
        2,
      )}\n`,
    );
    await expectRefusalCode(
      () =>
        syncReleaseMemoryForDevStand({
          action: 'apply',
          declaration: solo,
          policyDir,
          stateRoot,
          explicitSync: false,
        }),
      'dev-stand-policy-refused',
    );

    // 32-stand cap refused
    const thirtyTwo = Array.from({ length: 32 }, (_, idx) => ({
      unit: `stand-${idx}-api-dev.service`,
      reason: 'dev',
    }));
    await writeFile(
      path.join(policyDir, RELEASE_MEMORY_FILE),
      `${JSON.stringify(
        {
          schema: 'release-memory/v1',
          pauseSystemd: thirtyTwo,
          systemdSlice: 'dev-stands.slice',
        },
        null,
        2,
      )}\n`,
    );
    await expectRefusalCode(
      () =>
        syncReleaseMemoryForDevStand({
          action: 'apply',
          declaration: solo,
          policyDir,
          stateRoot,
          explicitSync: false,
        }),
      'dev-stand-policy-refused',
    );

    // Live judgeReleaseMemoryPolicy refusal preserves existing file untouched
    const beforeJudge = `${JSON.stringify(
      {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'existing-api-dev.service', reason: 'dev' }],
        systemdSlice: 'dev-stands.slice',
      },
      null,
      2,
    )}\n`;
    await writeFile(path.join(policyDir, RELEASE_MEMORY_FILE), beforeJudge);
    await expectRefusalCode(
      () =>
        syncReleaseMemoryForDevStand({
          action: 'apply',
          declaration: solo,
          policyDir,
          stateRoot,
          explicitSync: false,
          liveJudge: {
            systemd: {
              inspectUnits: async () => null,
              sliceServices: async () => null,
            },
          },
        }),
      'dev-stand-policy-refused',
    );
    expect(await readFile(path.join(policyDir, RELEASE_MEMORY_FILE), 'utf8')).toBe(
      beforeJudge,
    );
  });

  test('verifies outside-queue.json against exact sliceCgroupPath ("dev.slice/dev-stands.slice", no leading "/")', async () => {
    const root = await tempRoot('dev-stand-outside-queue-');
    const policyDir = path.join(root, 'etc-policy');
    await mkdir(policyDir, { recursive: true });

    // Valid exemptCgroups
    await writeFile(
      path.join(policyDir, OUTSIDE_QUEUE_POLICY_FILE),
      JSON.stringify({
        schema: 'node-outside-queue/v1',
        cpuPercent: 100,
        windowSeconds: 5,
        exemptCgroups: ['dev.slice/dev-stands.slice'],
      }),
    );
    const exempt = await checkOutsideQueueForDevStand({
      slice: 'dev-stands.slice',
      policyDir,
    });
    expect(exempt).toEqual({
      status: 'exempt',
      expectedCgroup: 'dev.slice/dev-stands.slice',
      warning: null,
    });

    // Malformed leading "/" or flat "dev-stands.slice" must warn naming exact "dev.slice/dev-stands.slice"!
    await writeFile(
      path.join(policyDir, OUTSIDE_QUEUE_POLICY_FILE),
      JSON.stringify({
        schema: 'node-outside-queue/v1',
        cpuPercent: 100,
        windowSeconds: 5,
        exemptCgroups: ['/dev-stands.slice', 'dev-stands.slice'],
      }),
    );
    const warned = await checkOutsideQueueForDevStand({
      slice: 'dev-stands.slice',
      policyDir,
    });
    expect(warned.status).toBe('warning');
    expect(warned.expectedCgroup).toBe('dev.slice/dev-stands.slice');
    expect(warned.warning).toContain('dev.slice/dev-stands.slice');
  });
});
