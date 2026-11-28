import { expect } from 'bun:test';
import path from 'node:path';
import { nativeScopeCommand } from '../../../../test/fixtures/linux-cgroup.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';

import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const linuxTest = testRequiring(missingFrom(needs.linux(), needs.root()));

const roots = temporaryRoots();
linuxTest(
  'Linux native scope: stock PM2 predecessor maintenance preserves admission and exact recovery boundaries',
  async () => {
    const PM2_HOME = await roots.forSockets('pm2-predecessor-maintenance-');
    const environmentWith = {
      PM2_HOME,
      PM2_LOG_FILE_PATH: path.join(PM2_HOME, 'owner-selected-daemon.log'),
    };
    const failures: unknown[] = [];
    try {
      /* The daemon lives in a cgroup of its own, beside the test's, as on a node. */
      const daemon = await runProcess(
        await nativeScopeCommand(
          [
            process.execPath,
            path.join(import.meta.dir, 'fixtures/pm2-daemon-in-own-scope.ts'),
          ],
          PM2_HOME,
        ),
        '/',
        { environmentWith, timeoutMs: 40000 },
      );
      if (daemon.exitCode !== 0)
        throw new Error(`PM2 daemon start failed: ${daemon.stderr}`);
      const result = await runProcess(
        await nativeScopeCommand(
          [
            process.execPath,
            'test',
            path.join(import.meta.dir, 'fixtures/pm2-predecessor-maintenance.fixture.ts'),
          ],
          PM2_HOME,
        ),
        path.resolve(devkitPackageRoot, '../..'),
        { environmentWith, timeoutMs: 90000 },
      );
      if (result.exitCode !== 0) throw nestedTestFailure(result);
      expect(result.stdout).toContain('NATIVE_PM2_PREDECESSOR_MAINTENANCE_VERIFIED');
      expect(result.stdout).toContain('NATIVE_PM2_LARGER_WINDOW_DEPLOY_VERIFIED');
      expect(result.stdout).toContain('NATIVE_PM2_DEPENDENCY_MAINTENANCE_VERIFIED');
    } catch (cause) {
      failures.push(cause);
    } finally {
      const cleanup = await runProcess(['pm2', 'kill'], '/', { environmentWith });
      if (cleanup.exitCode !== 0)
        failures.push(new Error(`Private PM2 cleanup failed: ${cleanup.stderr}`));
    }
    if (failures.length)
      throw new AggregateError(failures, 'Native maintenance or cleanup failed');
  },
  100000,
);
