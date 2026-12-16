import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readPauseHistory } from '../src/node/memory/pause-history.ts';
import {
  ReleaseMemoryPauseSchema,
  readReleaseMemoryPauseOrNull,
} from '../src/node/memory/pause-records.ts';
import { recoverReleaseMemoryPause } from '../src/node/memory/stand-pause.ts';
import {
  createSystemdStandControl,
  readSystemdSliceServices,
  readSystemdUnitStates,
  type SystemdCommandRunner,
  type SystemdUnitState,
} from '../src/node/memory/systemd-stand-control.ts';
import { ReleaseMemoryFileSchema } from '../src/node/policy/release-memory-contract.ts';
import { cmdOutcome } from './fixtures/release-memory-systemd-fixture.ts';

const tempRoot = temporaryRoots();

describe('release-memory/v1 systemd stand schemas and control', () => {
  test('validates systemd-only documents and rejects invalid or removed shapes by name', async () => {
    expect(
      ReleaseMemoryFileSchema.safeParse({
        schema: 'release-memory/v1',
        pauseSystemd: [
          { unit: 'dev-web.service', reason: 'dev web server' },
          { unit: 'worker@dev.service', reason: 'concrete template instance' },
        ],
        keepSystemd: [{ unit: 'dev-agent.service', reason: 'owner interactive' }],
        systemdSlice: 'dev-stands.slice',
      }).success,
    ).toBe(true);

    // Removed legacy keys are refused naming the key.
    const legacyPolicy = ReleaseMemoryFileSchema.safeParse({
      schema: 'release-memory/v1',
      pauseLegacy: [{ name: 'stand-a', reason: 'dev frontend' }],
    });
    expect(legacyPolicy.success).toBe(false);
    if (!legacyPolicy.success) {
      expect(legacyPolicy.error.issues.map((issue) => issue.message).join(' ')).toContain(
        'pauseLegacy',
      );
    }

    const invalidCases: unknown[] = [
      { schema: 'release-memory/v1' },
      { schema: 'release-memory/v1', pauseSystemd: [] },
      {
        schema: 'release-memory/v1',
        keepSystemd: [{ unit: 'dev-agent.service', reason: 'only kept' }],
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: Array.from({ length: 33 }, (_, index) => ({
          unit: `sys-${index}.service`,
          reason: 'r',
        })),
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'worker@.service', reason: 'template' }],
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: '-leading-dash.service', reason: 'flag injection' }],
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'dev-web.socket', reason: 'not a service' }],
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'dev-web.service', reason: 'ok' }],
        systemdSlice: '-bad.slice',
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: [
          { unit: 'dev-web.service', reason: 'first' },
          { unit: 'dev-web.service', reason: 'duplicate' },
        ],
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'dev-web.service', reason: 'pause' }],
        keepSystemd: [{ unit: 'dev-web.service', reason: 'keep' }],
      },
      {
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'dev-web.service', reason: 'systemd' }],
        keepLegacy: [{ name: 'legacy', reason: 'removed' }],
      },
    ];
    for (const candidate of invalidCases) {
      expect(ReleaseMemoryFileSchema.safeParse(candidate).success).toBe(false);
    }

    const basePause = {
      schema: 'release-memory-pause/v1',
      pid: 1234,
      process: {
        platform: 'linux',
        bootId: 'boot-1',
        namespace: 'pid:[1]',
        startId: '10',
      },
      stands: ['dev-web.service'],
      pausedAt: '2026-12-07T06:00:00.000Z',
    };
    // Valid pause record with explicit standKinds: systemd
    expect(
      ReleaseMemoryPauseSchema.safeParse({
        ...basePause,
        standKinds: { 'dev-web.service': 'systemd' },
      }).success,
    ).toBe(true);

    // Previous-version pause records without standKinds or with non-systemd kinds are honestly refused.
    const withoutKinds = ReleaseMemoryPauseSchema.safeParse(basePause);
    expect(withoutKinds.success).toBe(false);
    if (!withoutKinds.success) {
      expect(withoutKinds.error.issues.map((i) => i.message).join(' ')).toContain(
        'pause record from a previous version holds stands this version does not control: dev-web.service',
      );
    }
    const legacyKind = ReleaseMemoryPauseSchema.safeParse({
      ...basePause,
      standKinds: { 'dev-web.service': 'legacy-supervisor' },
    });
    expect(legacyKind.success).toBe(false);
    if (!legacyKind.success) {
      expect(legacyKind.error.issues.map((i) => i.message).join(' ')).toContain(
        'pause record from a previous version holds stands this version does not control: dev-web.service',
      );
    }
    expect(
      ReleaseMemoryPauseSchema.safeParse({ ...basePause, standKinds: {} }).success,
    ).toBe(false);
    expect(
      ReleaseMemoryPauseSchema.safeParse({
        ...basePause,
        standKinds: { 'other.service': 'systemd' },
      }).success,
    ).toBe(false);

    // File read path surfaces the honest refusal naming the uncontrolled stand.
    const legacyDir = await tempRoot('legacy-pause-record-');
    const legacyFile = path.join(legacyDir, '1234.json');
    await writeFile(legacyFile, JSON.stringify(basePause));
    await expect(readReleaseMemoryPauseOrNull(legacyFile)).rejects.toThrow(
      'pause record from a previous version holds stands this version does not control: dev-web.service',
    );
  });

  test('systemd-stand-control places flags before --, filters SliceOf, detects auto-restart, and calls reset-failed before start', async () => {
    const argvLog: Array<readonly string[]> = [];
    const unitTable = new Map<string, SystemdUnitState>([
      [
        'dev-web.service',
        { loadState: 'loaded', activeState: 'active', subState: 'running' },
      ],
      [
        'dev-starting.service',
        { loadState: 'loaded', activeState: 'activating', subState: 'start' },
      ],
      [
        'dev-crash.service',
        { loadState: 'loaded', activeState: 'activating', subState: 'auto-restart' },
      ],
      [
        'dev-failed.service',
        { loadState: 'loaded', activeState: 'failed', subState: 'failed' },
      ],
      [
        'dev-stopped.service',
        { loadState: 'loaded', activeState: 'inactive', subState: 'dead' },
      ],
      [
        'dev-missing.service',
        { loadState: 'not-found', activeState: 'inactive', subState: 'dead' },
      ],
    ]);

    const runner: SystemdCommandRunner = async (args) => {
      argvLog.push(args);
      const separator = args.indexOf('--');
      expect(separator).toBeGreaterThan(0);
      for (const flag of args.slice(0, separator)) {
        if (flag.startsWith('-')) expect(separator).toBeGreaterThan(args.indexOf(flag));
      }
      if (args[0] === 'show' && args.includes('--property=SliceOf')) {
        return cmdOutcome(
          'SliceOf=dev-web.service dev-run.scope dev-api.socket dev-missing.service dev-stopped.service nested.slice\n',
        );
      }
      if (args[0] === 'show') {
        const units = args.slice(separator + 1);
        const blocks = units.map((unit) => {
          const state = unitTable.get(unit) ?? {
            loadState: 'not-found',
            activeState: 'inactive',
            subState: 'dead',
          };
          return `Id=${unit}\nLoadState=${state.loadState}\nActiveState=${state.activeState}\nSubState=${state.subState}`;
        });
        return cmdOutcome(`${blocks.join('\n\n')}\n`);
      }
      if (args[0] === 'reset-failed') {
        const unit = args[separator + 1];
        if (unit !== undefined) {
          unitTable.set(unit, {
            loadState: 'loaded',
            activeState: 'inactive',
            subState: 'dead',
          });
        }
        return cmdOutcome('');
      }
      if (args[0] === 'start') {
        const unit = args[separator + 1];
        if (unit !== undefined) {
          unitTable.set(unit, {
            loadState: 'loaded',
            activeState: 'active',
            subState: 'running',
          });
        }
        return cmdOutcome('');
      }
      if (args[0] === 'stop') {
        const unit = args[separator + 1];
        if (unit !== undefined) {
          unitTable.set(unit, {
            loadState: 'loaded',
            activeState: 'inactive',
            subState: 'dead',
          });
        }
        return cmdOutcome('');
      }
      return cmdOutcome('', 1, 'unexpected');
    };

    const sliceServices = await readSystemdSliceServices('dev-stands.slice', runner);
    expect(sliceServices).toEqual(['dev-web.service', 'dev-stopped.service']);

    const control = createSystemdStandControl(runner);
    expect(
      await control.online([
        'dev-web.service',
        'dev-starting.service',
        'dev-crash.service',
        'dev-failed.service',
        'dev-stopped.service',
      ]),
    ).toEqual(['dev-web.service', 'dev-starting.service']);
    expect(
      await control.fallen([
        'dev-web.service',
        'dev-starting.service',
        'dev-crash.service',
        'dev-failed.service',
        'dev-stopped.service',
        'dev-missing.service',
      ]),
    ).toEqual(['dev-crash.service', 'dev-failed.service']);
    expect(await control.held(['dev-web.service', 'dev-missing.service'])).toEqual([
      'dev-web.service',
    ]);

    argvLog.length = 0;
    await control.start([
      'dev-failed.service',
      'dev-crash.service',
      'dev-stopped.service',
    ]);
    const resetCalls = argvLog.filter((args) => args[0] === 'reset-failed');
    const startCalls = argvLog.filter((args) => args[0] === 'start');
    expect(resetCalls).toEqual([
      ['reset-failed', '--', 'dev-failed.service'],
      ['reset-failed', '--', 'dev-crash.service'],
    ]);
    expect(startCalls.map((args) => args.join(' ')).sort()).toEqual([
      'start -- dev-crash.service',
      'start -- dev-failed.service',
      'start -- dev-stopped.service',
    ]);
    for (const unit of ['dev-failed.service', 'dev-crash.service']) {
      const resetIdx = argvLog.findIndex(
        (args) => args[0] === 'reset-failed' && args[2] === unit,
      );
      const startIdx = argvLog.findIndex(
        (args) => args[0] === 'start' && args[2] === unit,
      );
      expect(resetIdx).toBeGreaterThanOrEqual(0);
      expect(startIdx).toBeGreaterThan(resetIdx);
    }

    /* Positional mismatch and non-zero exit fail closed with null. */
    expect(
      await readSystemdUnitStates(['a.service', 'b.service'], async () =>
        cmdOutcome(
          'Id=a.service\nLoadState=loaded\nActiveState=active\nSubState=running\n',
        ),
      ),
    ).toBeNull();
    expect(
      await readSystemdUnitStates(['a.service'], async () => cmdOutcome('', 1)),
    ).toBeNull();
    expect(
      await readSystemdSliceServices('dev.slice', async () => cmdOutcome('', 1)),
    ).toBeNull();

    /* Recovery never classifies an activating/auto-restart unit as alreadyOnline; it runs reset-failed + start. */
    const crashRoot = await tempRoot('systemd-auto-restart-recovery-');
    const crashRecords = path.join(crashRoot, 'pauses');
    await mkdir(crashRecords, { recursive: true });
    await writeFile(
      path.join(crashRecords, '888801.json'),
      JSON.stringify({
        schema: 'release-memory-pause/v1',
        pid: 888_801,
        process: {
          platform: 'linux',
          bootId: 'dead-boot',
          namespace: 'pid:[1]',
          startId: '1',
        },
        stands: ['dev-crash.service'],
        standKinds: { 'dev-crash.service': 'systemd' },
        pausedAt: '2026-12-07T05:00:00.000Z',
      }),
    );
    unitTable.set('dev-crash.service', {
      loadState: 'loaded',
      activeState: 'activating',
      subState: 'auto-restart',
    });
    argvLog.length = 0;
    const recovered = await recoverReleaseMemoryPause({
      records: crashRecords,
      systemd: control,
      report: () => {},
      owner: async () => 'gone',
    });
    expect(recovered).toEqual(['dev-crash.service']);
    const crashResetIdx = argvLog.findIndex(
      (args) => args[0] === 'reset-failed' && args[2] === 'dev-crash.service',
    );
    const crashStartIdx = argvLog.findIndex(
      (args) => args[0] === 'start' && args[2] === 'dev-crash.service',
    );
    expect(crashResetIdx).toBeGreaterThanOrEqual(0);
    expect(crashStartIdx).toBeGreaterThan(crashResetIdx);
    const crashHistory = await readPauseHistory(crashRecords);
    expect(crashHistory.map((entry) => entry.outcome)).toEqual(['returned']);
  });
});
