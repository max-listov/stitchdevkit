import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AVAILABLE_RUN_MANAGER,
  MISSING_RUN_MANAGER,
} from '../../../../test/fixtures/available-run-manager.ts';
import { testRequiring } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { keepRunTime, RunTimeSchema } from '../../src/run-times.ts';
import { promisedBudget } from '../src/node/known-run.ts';
import type { SystemdStandControl } from '../src/node/memory/systemd-stand-control.ts';
import { takeNodeRunPlace } from '../src/node/run-place-acquire.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

/*
 * A check that had been measured at a megabyte asked for the whole budget of the node, as every run
 * does. Beside a holder of another whole budget that never fits, so on a node with budgets the place for
 * short runs stood empty, and in an ordinary place stands were stopped for a run of a second.
 */

const tempRoot = temporaryRoots();
const managedTest = testRequiring(MISSING_RUN_MANAGER);
const MIB = 1_024 ** 2;
const GIB = 1_024 ** 3;
const BUDGET = { memoryMb: 8_192, cpuPercent: 100, scratchMb: 1_024 };

test('a short run is promised what it needs, and every other run its whole budget', () => {
  const promised = (
    known: Parameters<typeof promisedBudget>[0],
    named?: number,
  ): number => promisedBudget(known, BUDGET, named, 32 * GIB).memoryMb;
  const took = (bytes: number) => ({
    ...{ bytes, peakBytes: bytes, runs: 1 },
    at: '2026-01-01T00:00:00Z',
  });
  expect(promised({ memory: took(1_280 * MIB) })).toBe(1_280);
  expect(promised({ memory: took(1) })).toBe(1);
  /* None of its runs was measured: a sixteenth of the machine. */
  expect(promised({ memory: null })).toBe(2_048);
  /* Never more than the budget its scope is held to. */
  expect(promised({ memory: took(64 * GIB) })).toBe(BUDGET.memoryMb);
  expect(promised(null)).toBe(BUDGET.memoryMb);
  /* The memory it names is its budget already. */
  expect(promised({ memory: took(1) }, 4_096)).toBe(BUDGET.memoryMb);
});

managedTest(
  'it takes the place at that and stops no stand, and its scope keeps the whole budget',
  async () => {
    const root = await tempRoot('short-run-need-');
    const policyDirectory = path.join(root, 'etc/stitchdevkit');
    const stateRoot = path.join(root, 'var/lib/stitchdevkit/apps');
    await mkdir(policyDirectory, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    const profileFile = path.join(policyDirectory, 'profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'test',
        stateRoot,
      }),
    );
    await writeNodeSettings(policyDirectory, {
      'queue-folder': stateRoot,
      places: 1,
      'run-budget': BUDGET,
      'pause-stands': { 'dev-frontend.service': 'dev server holds 3 GiB' },
      'stand-slice': 'dev-stands.slice',
      ...(AVAILABLE_RUN_MANAGER === 'system'
        ? { 'run-slice': { slice: 'system.slice' } }
        : {}),
    });
    await keepRunTime(
      path.join(stateRoot, 'run-progress'),
      RunTimeSchema.parse({
        schema: 'run-time/v1',
        id: crypto.randomUUID(),
        label: 'lint',
        project: 'app-alpha',
        kind: 'quality',
        status: 'passed',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        finishedAt: new Date(Date.now() - 20_000).toISOString(),
        durationMs: 40_000,
        failedStep: null,
        steps: [],
        command: 'lint',
        usage: { cpuMs: 1, peakMemoryBytes: 1_024 * MIB },
      }),
      'group',
    );
    const take = async (command: string) => {
      const stopped: string[] = [];
      const online = new Set(['dev-frontend.service']);
      const systemd: SystemdStandControl = {
        online: async (units) => units.filter((unit) => online.has(unit)),
        fallen: async () => [],
        held: async () => ['dev-frontend.service'],
        stop: async (units) => {
          for (const unit of units) {
            stopped.push(unit);
            online.delete(unit);
          }
        },
        start: async (units) => {
          for (const unit of units) online.add(unit);
        },
        sliceServices: async () => ['dev-frontend.service'],
      };
      const place = await takeNodeRunPlace({
        label: 'lint',
        project: 'app-alpha',
        kind: 'quality',
        command,
        profileFile,
        report: () => {},
        headroomDeps: {
          systemd,
          measure: async () => ({
            availableMemoryBytes: (online.size > 0 ? 5 : 10) * GIB,
            freeDiskBytes: 20 * GIB,
          }),
        },
      });
      if (place.status !== 'granted') throw new Error(`no place: ${place.status}`);
      try {
        const { admissions } = await readRunAdmissions(stateRoot);
        return {
          stopped,
          promisedMb: admissions[0]?.budget?.memoryMb,
          limit: place.wrapper.find((part) => part.startsWith('--property=MemoryMax=')),
        };
      } finally {
        await place.release();
      }
    };
    const limit = `--property=MemoryMax=${BUDGET.memoryMb}M`;
    expect(await take('lint')).toEqual({ stopped: [], promisedMb: 1_280, limit });
    /* Nobody has seen this command pass: it is promised the budget, and the stand makes room for it. */
    expect(await take('lint --everything')).toEqual({
      stopped: ['dev-frontend.service'],
      promisedMb: BUDGET.memoryMb,
      limit,
    });
  },
);
