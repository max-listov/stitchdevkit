import { describe, expect } from 'bun:test';
import { readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { runInstalledWorkloadGuard } from './fixtures/installed-workload-guard.ts';

const tempRoot = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

/*
 * The node binary an install publishes answers as `node-workload-guard` through a link into its
 * version directory, and that link is what a heavy run on the node executes. Placing a workload
 * in a scope needs root and a running systemd, so this proof lives in the native lane: it was a
 * branch inside an ordinary install test, taken only when that test ran as root, which the
 * unprivileged gate account never does, so it ran nowhere.
 */
describe('an installed node binary guards a workload', () => {
  nativeTest(
    'the guard link of an installed version runs a workload in a scope and returns its bytes',
    async () => {
      const targetRoot = await tempRoot.shortRoot('ha-guard-');
      const receipt = await installHostApps({
        packageRoot: path.resolve(import.meta.dir, '../..'),
        targetRoot,
        nodeId: 'node-example',
        buildBinary,
      });
      const guard = path.join(
        targetRoot,
        'usr/local/lib/stitchdevkit/apps',
        receipt.version,
        'node-workload-guard',
      );
      expect(await readlink(guard)).toBe('stitchdevkit-node');
      const workload = await runInstalledWorkloadGuard({
        root: targetRoot,
        executable: guard,
      });
      expect(workload.status).toBe('completed');
      if (workload.status === 'completed') {
        expect(workload.exitCode).toBe(0);
        expect([...workload.stdout]).toEqual([0, 128, 255]);
        expect(new TextDecoder().decode(workload.stderr)).toBe('error');
      }
    },
  );

  nativeTest(
    'a program a person installed prepares an empty node with itself, without a package or a Bun',
    async () => {
      const home = await tempRoot('ha-person-');
      const targetRoot = await tempRoot.shortRoot('ha-itself-');
      const program = path.join(home, 'devkit');
      await buildBinary(
        path.resolve(import.meta.dir, '../src/node/commands/multicall-cli.ts'),
        program,
      );
      const prepared = await requireProcess(
        [
          program,
          'apps-install',
          '--target-root',
          targetRoot,
          '--node-id',
          'node-example',
        ],
        home,
        { environment: { PATH: '/usr/bin:/bin', HOME: home } },
      );
      const { version } = z.object({ version: z.string() }).parse(JSON.parse(prepared));
      const installed = path.join(targetRoot, 'usr/local/bin/devkit');
      expect(await realpath(installed)).toBe(
        path.join(
          await realpath(targetRoot),
          `usr/local/lib/stitchdevkit/apps/${version}/stitchdevkit-node`,
        ),
      );
      expect((await readFile(installed)).equals(await readFile(program))).toBe(true);
    },
  );
});
