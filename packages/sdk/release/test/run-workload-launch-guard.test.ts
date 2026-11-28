import { describe, expect, test } from 'bun:test';
import {
  currentInstalledGuard,
  type InstalledGuardProbe,
  resolveInstalledGuard,
} from '../src/run/workload/launch-guard.ts';

/** A machine where the binary and its guard link are the same file. */
function installed(changes: Partial<InstalledGuardProbe> = {}): InstalledGuardProbe {
  return {
    compiled: true,
    execPath: '/opt/node/bin/node-multicall',
    guardName: 'node-workload-guard',
    stat: async () => ({ dev: 64, ino: 4242 }),
    ...changes,
  };
}

describe('an installed launcher starts the guard that is its own binary', () => {
  test('a launcher running from source has no installed guard and reads nothing', async () => {
    let reads = 0;
    const guard = await resolveInstalledGuard(
      installed({
        compiled: false,
        stat: async () => {
          reads += 1;
          return { dev: 1, ino: 1 };
        },
      }),
    );
    expect(guard).toBeUndefined();
    expect(reads).toBe(0);
  });

  test('the guard link beside the binary with the same device and inode is the guard', async () => {
    expect(await resolveInstalledGuard(installed())).toEqual([
      '/opt/node/bin/node-workload-guard',
    ]);
  });

  test('a file of the same name that is another inode or device is refused', async () => {
    const identities = new Map([
      ['/opt/node/bin/node-multicall', { dev: 64, ino: 4242 }],
    ]);
    for (const other of [
      { dev: 64, ino: 4243 },
      { dev: 65, ino: 4242 },
    ]) {
      const probe = installed({
        stat: async (file) => identities.get(file) ?? other,
      });
      await expect(resolveInstalledGuard(probe)).rejects.toThrow(
        'run-workload-guard-identity-mismatch',
      );
    }
  });

  test('a missing guard is the native failure and is not replaced by a guess', async () => {
    const probe = installed({
      stat: async (file) => {
        if (file.endsWith('node-workload-guard'))
          throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
        return { dev: 64, ino: 4242 };
      },
    });
    await expect(resolveInstalledGuard(probe)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('this test process runs from source, so its own launcher has no installed guard', async () => {
    expect(await currentInstalledGuard()).toBeUndefined();
  });
});
