import { describe, expect, test } from 'bun:test';
import type { NodeSurfaceUpdate } from '../src/node/update/surface-update.ts';
import { runNodeSurfaceUpdate } from '../src/node/update/surface-update-cli.ts';

/**
 * The surface update command as a command, not as the function inside it.
 *
 * Two shipped commands were once compiled into binaries with no entry point at
 * all: they printed nothing, exited zero, and every test pointed at the
 * exported function inside. A function is not a command, and the argument
 * handling between them is exactly where that gap lives.
 */

describe('the command that updates the surface', () => {
  test.each(['failed', 'unavailable', 'current', 'updated'] satisfies Array<
    NodeSurfaceUpdate['status']
  >)('the %s outcome has an honest CLI exit code', async (status) => {
    let printed = '';
    const code = await runNodeSurfaceUpdate({
      args: [],
      write: (value) => {
        printed = value;
      },
      update: async () => ({
        schema: 'node-surface-update/v1',
        status,
        installedVersion: '1.0.0',
        availableVersion: '1.0.0',
        resolvesFrom: 'signed-origin',
        detail: 'fixture',
        checkedAt: '2026-09-26T00:00:00Z',
        hold: null,
      }),
    });
    expect(code).toBe(status === 'failed' || status === 'unavailable' ? 1 : 0);
    expect(JSON.parse(printed).status).toBe(status);
  });
  test('a check asks without installing and prints the answer', async () => {
    let printed = '';
    let sawDryRun: boolean | undefined;

    await runNodeSurfaceUpdate({
      args: ['--check'],
      write: (value) => {
        printed = value;
      },
      update: async (options) => {
        sawDryRun = options.dryRun;
        return {
          schema: 'node-surface-update/v1',
          status: 'available',
          installedVersion: '1.0.0',
          availableVersion: '2.0.0',
          resolvesFrom: 'signed-origin',
          detail: '1.0.0 -> 2.0.0',
          checkedAt: '2026-08-26T00:00:00.000Z',
          hold: null,
        };
      },
    });

    expect(sawDryRun).toBe(true);
    expect(JSON.parse(printed).availableVersion).toBe('2.0.0');
  });

  test('without the switch it is not a dry run', async () => {
    let sawDryRun: boolean | undefined = true;

    await runNodeSurfaceUpdate({
      args: [],
      write: () => undefined,
      update: async (options) => {
        sawDryRun = options.dryRun;
        return {
          schema: 'node-surface-update/v1',
          status: 'unbound',
          installedVersion: null,
          availableVersion: null,
          resolvesFrom: 'public-mirror',
          detail: 'nothing is bound',
          checkedAt: '2026-08-26T00:00:00.000Z',
          hold: null,
        };
      },
    });

    expect(sawDryRun).toBeUndefined();
  });

  test('a declared runtime reaches the update', async () => {
    let sawRuntime: string | undefined;

    await runNodeSurfaceUpdate({
      args: ['--check', '--runtime', '/opt/runtime/bun'],
      write: () => undefined,
      update: async (options) => {
        sawRuntime = options.runtime;
        return {
          schema: 'node-surface-update/v1',
          status: 'current',
          installedVersion: '1.0.0',
          availableVersion: '1.0.0',
          resolvesFrom: 'signed-origin',
          detail: 'current',
          checkedAt: '2026-08-26T00:00:00.000Z',
          hold: null,
        };
      },
    });

    expect(sawRuntime).toBe('/opt/runtime/bun');
  });

  /* Opposites given together mean the operator does not know which they want. */
  test('holding and releasing at once is refused', async () => {
    await expect(
      runNodeSurfaceUpdate({
        args: ['--hold', 'incident', '--unhold'],
        write: () => undefined,
        update: async () => {
          throw new Error('must not run');
        },
      }),
    ).rejects.toThrow('opposites');
  });
});
