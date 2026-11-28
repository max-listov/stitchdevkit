import { expect } from 'bun:test';
import path from 'node:path';
import type { z } from 'zod';
import { MaintenancePm2ConfigSchema } from './maintenance-pm2-config.ts';

type MaintenancePm2Case = z.infer<typeof MaintenancePm2ConfigSchema>['fault'];

/**
 * The maintenance cases in three parts of about the same length, one file each.
 *
 * All of them ran one after another inside one test: 176 s, one worker of the lane for the whole
 * of it. In two halves they took 151 s and 140 s of a whole gate run, in both lanes, and were the
 * longest files of both: once its other files are spread over its workers, a lane ends with its
 * longest file. The transitions the cases timed came to 70 s and 54 s of those halves; the rest,
 * about nine seconds a case, is each case's own fixture and bootstrap. Every third case to a part
 * gives transitions of 40 s, 31 s and 53 s by the same times, and the third part, which holds two
 * of the long ones (`lifecycle`, `browser`), has five cases where the others have six: about a
 * hundred seconds a part. The parts use separate runners and PM2 homes; the lane builds their
 * common Next application with the dependencies it installed.
 */
export const MAINTENANCE_PM2_PARTS: readonly [
  readonly MaintenancePm2Case[],
  readonly MaintenancePm2Case[],
  readonly MaintenancePm2Case[],
] = [
  MaintenancePm2ConfigSchema.shape.fault.options.filter((_, index) => index % 3 === 0),
  MaintenancePm2ConfigSchema.shape.fault.options.filter((_, index) => index % 3 === 1),
  MaintenancePm2ConfigSchema.shape.fault.options.filter((_, index) => index % 3 === 2),
];

interface FixtureOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run one part of the cases in the native fixture, under the PM2 home the caller owns, and stop
 * that PM2 whatever the outcome. The caller supplies what a test package takes from the shared
 * test support, so this module is the same file in the source tree and in an installed lane.
 */
export async function runMaintenancePm2Part(input: {
  part: 0 | 1 | 2;
  pm2Home: string;
  repositoryRoot: string;
  scoped: (
    argv: [string, ...string[]],
    scratch: string,
  ) => Promise<[string, ...string[]]>;
  run: (
    argv: [string, ...string[]],
    cwd: string,
    options: { environmentWith: Record<string, string>; timeoutMs: number },
  ) => Promise<FixtureOutcome>;
}): Promise<void> {
  const cases = MAINTENANCE_PM2_PARTS[input.part];
  const environmentWith = {
    PM2_HOME: input.pm2Home,
    DEVKIT_MAINTENANCE_PM2_CASES: JSON.stringify(cases),
  };
  try {
    /* The daemon lives in a cgroup of its own, beside the test's, as on a node. */
    const daemon = await input.run(
      await input.scoped(
        [process.execPath, path.join(import.meta.dir, 'pm2-daemon-in-own-scope.ts')],
        input.pm2Home,
      ),
      '/',
      { environmentWith, timeoutMs: 40000 },
    );
    if (daemon.exitCode !== 0)
      throw new Error(`PM2 daemon start failed: ${daemon.stderr || daemon.stdout}`);
    const result = await input.run(
      await input.scoped(
        [
          process.execPath,
          'test',
          path.join(import.meta.dir, 'maintenance-pm2-native.fixture.ts'),
        ],
        input.pm2Home,
      ),
      input.repositoryRoot,
      { environmentWith, timeoutMs: 300000 },
    );
    if (result.exitCode !== 0) {
      console.log(result.stdout);
      /* The gate keeps a kilobyte of each failure: the fixture's report must open it. */
      const report = result.stderr
        .split('\n')
        .find((line) => line.startsWith('error: maintenance native failure:'));
      throw new Error(
        `Native maintenance fixture exited ${result.exitCode}\n${report ?? ''}\n${result.stderr || result.stdout}`,
      );
    }
    expect(result.stdout).toContain(
      `"maintenancePm2":"verified","cases":${cases.length}`,
    );
    console.log(
      result.stdout
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .join('\n'),
    );
    console.log(
      result.stderr
        .split('\n')
        .filter((line) =>
          /^\s*\d+ (?:pass|fail|expect\(\)|test)|^Ran \d+ test/.test(line),
        )
        .join('\n'),
    );
  } finally {
    const cleanup = await input.run(['pm2', 'kill'], process.cwd(), {
      environmentWith: { PM2_HOME: input.pm2Home },
      timeoutMs: 15000,
    });
    expect(cleanup.exitCode).toBe(0);
  }
}
