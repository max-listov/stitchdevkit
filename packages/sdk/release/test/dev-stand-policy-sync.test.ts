import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import {
  checkOutsideQueueForDevStand,
  syncReleaseMemoryForDevStand,
} from '../src/dev-stand/policy-sync.ts';
import { readNodeSettings } from '../src/node/settings/node-settings.ts';
import {
  expectRefusalCode,
  makeSampleDeclaration,
} from './fixtures/dev-stand-launcher-host.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

const listsOf = (directory: string) =>
  readNodeSettings(directory, (settings) => ({
    pause: settings['pause-stands'],
    keep: settings['keep-stands'],
    slice: settings['stand-slice'],
  }));

const oneRole = (
  id: string,
  mode: 'pausable' | 'keep',
  slice?: string,
): ReturnType<typeof defineDevStand> =>
  defineDevStand({
    id,
    ...(slice === undefined ? {} : { slice }),
    roles: [
      {
        id: 'api',
        command: { executable: 'bun' },
        memoryPause: { mode, reason: 'dev' },
      },
    ],
  });

describe('a stand is listed for memory pauses in the settings of its node', () => {
  test('other stands stay, a role moves between the lists with its mode, and removal takes both away', async () => {
    const root = await tempRoot('dev-stand-policy-');
    const policyDir = path.join(root, 'etc-policy');
    await writeNodeSettings(policyDir, {
      'pause-stands': { 'other-api-dev.service': 'other stand' },
      'keep-stands': { 'small-bot-dev.service': 'always on' },
      'stand-slice': 'dev-stands.slice',
    });
    const sync = (
      action: 'apply' | 'remove',
      declaration: ReturnType<typeof makeSampleDeclaration>,
    ) =>
      syncReleaseMemoryForDevStand({
        action,
        declaration,
        policyDir,
        explicitSync: true,
      });

    const declaration = makeSampleDeclaration();
    expect((await sync('apply', declaration)).status).toBe('updated');
    expect((await sync('apply', declaration)).status).toBe('unchanged');
    const applied = listsOf(policyDir);
    expect(applied.keep).toEqual({ 'small-bot-dev.service': 'always on' });
    expect(Object.keys(applied.pause)).toEqual([
      'other-api-dev.service',
      'demo-app-api-dev.service',
      'demo-app-web-dev.service',
    ]);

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
    await sync('apply', flipped);
    expect(listsOf(policyDir)).toEqual({
      pause: {
        'other-api-dev.service': 'other stand',
        'demo-app-api-dev.service': 'API dev watcher',
      },
      keep: {
        'small-bot-dev.service': 'always on',
        'demo-app-web-dev.service': 'operator inspecting web',
      },
      slice: 'dev-stands.slice',
    });

    await sync('remove', flipped);
    expect(listsOf(policyDir)).toEqual({
      pause: { 'other-api-dev.service': 'other stand' },
      keep: { 'small-bot-dev.service': 'always on' },
      slice: 'dev-stands.slice',
    });
  });

  test('stands registered at once keep each other', async () => {
    const policyDir = path.join(await tempRoot('dev-stand-policy-both-'), 'etc-policy');
    await writeNodeSettings(policyDir, {});
    const ids = Array.from({ length: 24 }, (_, index) => `stand-${index + 10}`);
    await Promise.all(
      ids.map((id) =>
        syncReleaseMemoryForDevStand({
          action: 'apply',
          declaration: oneRole(id, 'pausable'),
          policyDir,
          explicitSync: true,
        }),
      ),
    );
    expect(Object.keys(listsOf(policyDir).pause).sort()).toEqual(
      ids.map((id) => `${id}-api-dev.service`),
    );
  });

  test('a stand no run stops needs no other stand that a run may stop', async () => {
    const policyDir = path.join(await tempRoot('dev-stand-policy-keep-'), 'etc-policy');
    await mkdir(policyDir, { recursive: true });
    const sync = (action: 'apply' | 'remove', id: string, mode: 'pausable' | 'keep') =>
      syncReleaseMemoryForDevStand({
        action,
        declaration: oneRole(id, mode),
        policyDir,
        explicitSync: true,
      });
    await sync('apply', 'keep-only', 'keep');
    await sync('apply', 'solo', 'pausable');
    await sync('remove', 'solo', 'pausable');
    expect(listsOf(policyDir)).toEqual({
      pause: {},
      keep: { 'keep-only-api-dev.service': 'dev' },
      slice: 'dev-stands.slice',
    });
  });

  test('a conflict, a value nobody can read, a full list and an unknown unit are refused and change nothing', async () => {
    const root = await tempRoot('dev-stand-policy-edge-');
    const policyDir = path.join(root, 'etc-policy');
    const apply = (
      input: Partial<Parameters<typeof syncReleaseMemoryForDevStand>[0]> = {},
    ) =>
      syncReleaseMemoryForDevStand({
        action: 'apply',
        declaration: oneRole('solo', 'pausable'),
        policyDir,
        explicitSync: false,
        ...input,
      });
    const refused = async (
      settings: Record<string, unknown>,
      input: Parameters<typeof apply>[0] = {},
    ) => {
      const file = await writeNodeSettings(policyDir, settings);
      const before = await Bun.file(file).text();
      const refusal = await expectRefusalCode(
        () => apply(input),
        'dev-stand-policy-refused',
      );
      expect(await Bun.file(file).text()).toBe(before);
      return refusal.message;
    };

    expect(
      await refused(
        { 'stand-slice': 'dev-stands.slice' },
        { declaration: oneRole('other', 'pausable', 'custom-dev.slice') },
      ),
    ).toContain('custom-dev.slice');
    expect(await refused({ 'pause-stands': [{ name: 'legacy-stand' }] })).toContain(
      'pause-stands',
    );
    const thirtyTwo = Array.from({ length: 32 }, (_, index) => [
      `stand-${index}-api-dev.service`,
      'dev',
    ]);
    await refused({ 'pause-stands': Object.fromEntries(thirtyTwo) });
    expect(
      await refused(
        { 'pause-stands': { 'existing-api-dev.service': 'dev' } },
        {
          liveJudge: {
            systemd: {
              inspectUnits: async () => null,
              sliceServices: async () => null,
            },
          },
        },
      ),
    ).toContain('systemd');

    /* A host without a settings folder is nobody's node: said, and refused to whoever insisted. */
    const absent = absentPath(root, 'missing-policy-dir');
    expect((await apply({ policyDir: absent })).status).toBe('skipped');
    await expectRefusalCode(
      () => apply({ policyDir: absent, explicitSync: true }),
      'dev-stand-policy-refused',
    );
  });

  test('verifies the setting outside-queue against exact sliceCgroupPath ("dev.slice/dev-stands.slice", no leading "/")', async () => {
    const root = await tempRoot('dev-stand-outside-queue-');
    const policyDir = path.join(root, 'etc-policy');
    await mkdir(policyDir, { recursive: true });

    // Valid exemptCgroups
    await writeNodeSettings(policyDir, {
      'outside-queue': {
        cpuPercent: 100,
        windowSeconds: 5,
        exemptCgroups: ['dev.slice/dev-stands.slice'],
      },
    });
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
    await writeNodeSettings(policyDir, {
      'outside-queue': {
        cpuPercent: 100,
        windowSeconds: 5,
        exemptCgroups: ['/dev-stands.slice', 'dev-stands.slice'],
      },
    });
    const warned = await checkOutsideQueueForDevStand({
      slice: 'dev-stands.slice',
      policyDir,
    });
    expect(warned.status).toBe('warning');
    expect(warned.expectedCgroup).toBe('dev.slice/dev-stands.slice');
    expect(warned.warning).toContain('dev.slice/dev-stands.slice');
  });
});
