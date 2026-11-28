import { expect, test } from 'bun:test';
import path from 'node:path';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import {
  STOP_TIMEOUT_SCENARIO_GROUPS,
  STOP_TIMEOUT_SCENARIOS,
  STOP_TIMEOUT_SCENARIOS_ENVIRONMENT,
} from './fixtures/pm2-predecessor-stop-timeout-scenarios.ts';

const roots = temporaryRoots();

/** One group of scenarios under a PM2 daemon of its own, which it kills whatever the outcome. */
async function runGroup(group: readonly string[]): Promise<unknown[]> {
  const PM2_HOME = await roots.forSockets('pm2-predecessor-timeout-');
  const failures: unknown[] = [];
  try {
    const result = await runProcess(
      [
        process.execPath,
        'test',
        path.join(import.meta.dir, 'fixtures/pm2-predecessor-stop-timeout.fixture.ts'),
      ],
      path.resolve(devkitPackageRoot, '../..'),
      {
        environmentWith: {
          PM2_HOME,
          [STOP_TIMEOUT_SCENARIOS_ENVIRONMENT]: JSON.stringify(group),
        },
        timeoutMs: 90_000,
      },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stdout).toContain(
      `NATIVE_PM2_PREDECESSOR_STOP_TIMEOUT_VERIFIED ${JSON.stringify(group)}`,
    );
  } catch (error) {
    failures.push(error);
  } finally {
    try {
      const cleanup = await runProcess(['pm2', 'kill'], '/', {
        environmentWith: { PM2_HOME },
      });
      if (cleanup.exitCode !== 0)
        failures.push(
          new Error(`Private PM2 cleanup failed: ${cleanup.stdout}\n${cleanup.stderr}`),
        );
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

test('native PM2 refuses an unproven predecessor stop window before any stop', async () => {
  expect(STOP_TIMEOUT_SCENARIO_GROUPS.flat().sort()).toEqual(
    Object.keys(STOP_TIMEOUT_SCENARIOS).sort(),
  );
  const failures = (await Promise.all(STOP_TIMEOUT_SCENARIO_GROUPS.map(runGroup))).flat();
  if (failures.length)
    throw new AggregateError(
      failures,
      'Native PM2 stop-window regression or cleanup failed',
    );
}, 100_000);
