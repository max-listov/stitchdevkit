import { expect, test } from 'bun:test';
import path from 'node:path';
import { NATIVE_NEXT_TEMPLATE } from '../../../../test/fixtures/linux-cgroup.ts';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots();
const fileRoot = temporaryRoots({ lifetime: 'file' });
let sharedNextTemplate: Promise<string> | undefined;

function nextTemplatePath(): Promise<string> {
  sharedNextTemplate ??= fileRoot('pm2-next-stop-template-').then((root) =>
    path.join(root, 'next-pm2-template'),
  );
  return sharedNextTemplate;
}

for (const signal of ['SIGINT', 'SIGTERM'])
  test(`real Next + Bun + PM2 stop and forward recovery: ${signal}`, async () => {
    const PM2_HOME = await tempRoot.forSockets('pm2-next-stop-');
    const environmentWith = {
      PM2_HOME,
      PM2_KILL_SIGNAL: signal,
      [NATIVE_NEXT_TEMPLATE]: Bun.env[NATIVE_NEXT_TEMPLATE] ?? (await nextTemplatePath()),
    };
    try {
      const result = await runProcess(
        [
          process.execPath,
          'test',
          './packages/sdk/release/test/fixtures/pm2-next-stop.fixture.ts',
        ],
        path.resolve(devkitPackageRoot, '../..'),
        { environmentWith, timeoutMs: 130000 },
      );
      if (result.exitCode !== 0) throw nestedTestFailure(result);
      expect(result.stdout).toContain('"httpDrain":200');
      console.log(
        result.stdout
          .split('\n')
          .filter((l) => l.startsWith('{'))
          .join('\n'),
      );
    } finally {
      await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
    }
  }, 140000);
