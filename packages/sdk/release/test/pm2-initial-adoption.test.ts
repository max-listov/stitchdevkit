import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { Pm2InitialAdoptionSchema } from '../src/adapters/pm2-initial-contract.ts';

const tempRoot = temporaryRoots();

test('initial PM2 declaration refuses escaping artifacts', () => {
  expect(
    Pm2InitialAdoptionSchema.safeParse({
      processes: {
        app: { root: '/srv/example', artifacts: ['../outside'], stateEnvironment: [] },
      },
    }).success,
  ).toBe(false);
});

test.each(['caller', 'file'])(
  'PM2 recovery is proven on a private daemon: %s',
  async (source) => {
    const home = await tempRoot.forSockets('initial-pm2-daemon-');
    const environmentWith = { PM2_HOME: home, INITIAL_STATE_SOURCE: source };
    try {
      const {
        exitCode: code,
        stdout,
        stderr,
      } = await runProcess(
        [
          'bun',
          'test',
          './packages/sdk/release/test/fixtures/initial-pm2-worker.fixture.ts',
        ],
        path.resolve(devkitPackageRoot, '../..'),
        { environmentWith, timeoutMs: 40_000 },
      );
      if (code !== 0) throw new Error(`${stdout}\n${stderr}`);
      expect(stdout).toContain('INITIAL_PM2_RESTORED_STATE_AND_FAILED_ACTIVATION');
    } finally {
      await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
    }
  },
  45_000,
);
