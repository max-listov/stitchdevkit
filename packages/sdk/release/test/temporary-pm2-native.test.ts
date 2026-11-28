import { expect } from 'bun:test';
import path from 'node:path';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const roots = temporaryRoots();
linuxTest(
  'native PM2 temporary registrations and historical reconciliation preserve exact evidence',
  async () => {
    const PM2_HOME = await roots.forSockets('temporary-pm2-native-');
    const environmentWith = { PM2_HOME };
    try {
      const result = await runProcess(
        [
          process.execPath,
          'test',
          './packages/sdk/release/test/fixtures/temporary-pm2-native.fixture.ts',
        ],
        path.resolve(devkitPackageRoot, '../..'),
        { environmentWith, timeoutMs: 60_000 },
      );
      if (result.exitCode !== 0) throw nestedTestFailure(result);
      expect(result.stdout).toContain('"temporaryPm2":"verified"');
      console.log(
        result.stdout
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .join('\n'),
      );
    } finally {
      const cleanup = await runProcess(['pm2', 'kill'], process.cwd(), {
        environmentWith,
        timeoutMs: 15_000,
      });
      expect(cleanup.exitCode).toBe(0);
    }
  },
  80_000,
);
