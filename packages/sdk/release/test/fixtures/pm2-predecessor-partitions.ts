import { expect } from 'bun:test';
import path from 'node:path';
import { nativeScopeCommand } from '../../../../../test/fixtures/linux-cgroup.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { writePm2SysmonitDisabled } from '../../src/supervisor/pm2-sysmonit.ts';

import { predecessorPartitions } from './pm2-predecessor-cases.ts';

const temporaryRoot = temporaryRoots();

export function testPredecessorPartition(key: keyof typeof predecessorPartitions): void {
  const partition = predecessorPartitions[key];
  /* Predecessor replacement captures process groups and listeners from Linux's process table. */
  testRequiring(missingFrom(needs.linux(), needs.root()))(
    partition.name,
    async () => {
      const PM2_HOME = await temporaryRoot.forSockets('pm2-predecessor-replacement-');
      /* Disable PM2 7.1+ SysMetrics before the isolated daemon boots so 30s df/mount ticks never collide with post-stop cgroup checks. */
      await writePm2SysmonitDisabled(PM2_HOME);
      const environmentWith = { PM2_HOME, DEVKIT_PM2_PREDECESSOR_CASE: key };
      const failures: unknown[] = [];
      try {
        const result = await runProcess(
          await nativeScopeCommand(
            [
              process.execPath,
              'test',
              path.join(import.meta.dir, 'pm2-predecessor-replacement.fixture.ts'),
            ],
            PM2_HOME,
          ),
          path.resolve(import.meta.dir, '..'),
          { environmentWith, timeoutMs: 240000 },
        );
        console.log(
          `Native PM2 ${key} qualifier: exit=${result.exitCode}, stdout=${Buffer.byteLength(result.stdout)} bytes, stderr=${Buffer.byteLength(result.stderr)} bytes`,
        );
        if (result.exitCode !== 0) {
          console.error(result.stderr);
          throw new Error(
            `Native PM2 ${key} qualifier exited ${result.exitCode}\n${result.stderr}\nNative stdout tail:\n${result.stdout.slice(-16384)}`,
          );
        }
        expect(result.stderr).toMatch(/\b1 pass\b/);
        expect(result.stderr).toMatch(/\b0 fail\b/);
        for (const marker of partition.markers) expect(result.stdout).toContain(marker);
      } catch (error) {
        failures.push(error);
      }
      try {
        const stopped = await runProcess(['pm2', 'kill'], process.cwd(), {
          environmentWith,
        });
        if (stopped.exitCode !== 0)
          throw new Error(
            `Private PM2 cleanup failed: ${stopped.stdout}\n${stopped.stderr}`,
          );
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(failures, `Native ${key} qualifier or cleanup failed`);
    },
    250000,
  );
}
