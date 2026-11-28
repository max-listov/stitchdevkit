import { expect } from 'bun:test';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const roots = temporaryRoots();
testRequiring(missingFrom(needs.linux(), needs.command('stitchwire')))(
  'application services cross a native isolated Wire broker with private PM2 and managed systemd',
  async () => {
    const environmentWith = {
      PM2_HOME: await roots.forSockets('application-wire-pm2-'),
      PM2_KILL_SIGNAL: 'SIGINT',
    };
    try {
      const result = await runProcess(
        [
          process.execPath,
          'test',
          path.join(import.meta.dir, 'fixtures/application-wire-native.fixture.ts'),
        ],
        process.cwd(),
        { environmentWith, timeoutMs: 180_000 },
      );
      if (result.exitCode !== 0) throw nestedTestFailure(result);
      expect(result.stdout).toContain(
        '"applicationWireNative":"pm2","status":"verified"',
      );
      if (process.getuid?.() === 0)
        expect(result.stdout).toContain(
          '"applicationWireNative":"systemd","status":"verified"',
        );
      console.log(result.stdout);
    } finally {
      const cleanup = await runProcess(['pm2', 'kill'], '/', { environmentWith });
      expect(cleanup.exitCode).toBe(0);
    }
  },
  190_000,
);
