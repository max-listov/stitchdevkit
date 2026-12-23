import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runLocalBuildResourceCheck } from '../src/build/build-resource-context.ts';
import type { ReleaseGateStep } from '../src/contract/commands.ts';
import type { GateMeasurement } from '../src/plan/gate-measurement-contract.ts';
import { measuringGates } from '../src/plan/gate-measurements.ts';
import { runGateWaves } from '../src/plan/gate-waves.ts';
import { describeGateMeasurements } from '../src/release/gate-summary.ts';

const tempRoot = temporaryRoots();
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const HELD_MS = 1_500;

function gate(id: string, script: string, memoryMb?: number): ReleaseGateStep {
  return {
    id,
    phase: 'validate',
    dependsOn: [],
    command: {
      executable: process.execPath,
      args: ['-e', script],
      ...(memoryMb === undefined ? {} : { buildResourceLimits: { memoryMb } }),
    },
  };
}

/** One gate holds 96 MiB for a second and a half; the other ends at once. */
async function runTwoGates(memoryMb?: number): Promise<GateMeasurement[]> {
  const root = await tempRoot('gate-measurements-');
  const measured: GateMeasurement[] = [];
  await runLocalBuildResourceCheck(
    () =>
      measuringGates(measured, () =>
        runGateWaves({
          projectRoot: root,
          batches: [
            [
              gate(
                'heavy',
                `const held = Buffer.alloc(96 * 1024 * 1024, 1); await Bun.sleep(${HELD_MS}); held[0] = 2;`,
                memoryMb,
              ),
              gate('light', '0', memoryMb),
            ],
          ],
        }),
      ),
    {
      nodeRunPlace: null,
      measure: async () => ({
        availableMemoryBytes: 64 * GIB,
        hostAvailableMemoryBytes: 64 * GIB,
        cgroup: { status: 'not-applicable' },
      }),
      report: () => {},
    },
  );
  return measured;
}

test('gates that declare no memory run one after the other, and each says it waited, ran, and peaked', async () => {
  const measured = await runTwoGates();
  const heavy = measured.find((entry) => entry.gate === 'heavy');
  const light = measured.find((entry) => entry.gate === 'light');
  if (!heavy || !light)
    throw new Error(`both gates measured: ${JSON.stringify(measured)}`);
  expect(heavy.admission).toBe('exclusive-unbudgeted');
  expect(light.admission).toBe('exclusive-unbudgeted');
  /* The light gate was queued for the whole life of the heavy one, and ran for almost nothing. */
  expect(light.queuedMs).toBeGreaterThanOrEqual(HELD_MS);
  expect(heavy.runMs).toBeGreaterThanOrEqual(HELD_MS);
  expect(heavy.peakRssBytes ?? 0).toBeGreaterThanOrEqual(96 * MIB);
  const summary = describeGateMeasurements(measured);
  expect(summary[0]).toContain('exclusive-unbudgeted ×2');
  expect(summary.join('\n')).toMatch(/light ran \d+\.\ds after \d+\.\ds queued/u);
  /* The first gate is queued too while a loaded host admits it, and the line says so. */
  expect(summary.join('\n')).toMatch(
    /heavy ran \d+\.\ds(?: after \d+\.\ds queued)? · peak \d+ MiB/u,
  );
}, 60_000);

test('the same gates declaring their memory start together, and nothing queues them', async () => {
  const measured = await runTwoGates(256);
  expect(measured.map((entry) => entry.admission)).toEqual(['admitted', 'admitted']);
  const light = measured.find((entry) => entry.gate === 'light');
  expect(light?.queuedMs ?? Number.POSITIVE_INFINITY).toBeLessThan(HELD_MS);
  expect(measured.map((entry) => entry.gate)).toEqual(['light', 'heavy']);
}, 60_000);
