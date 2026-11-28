import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runNodeOriginReplica } from '../src/node/update/origin-replica-cli.ts';
import type { NodeSurfaceUpdate } from '../src/node/update/surface-update.ts';
import { runNodeSurfaceUpdate } from '../src/node/update/surface-update-cli.ts';

/**
 * The two commands as commands, not as the functions inside them.
 *
 * Two shipped commands were once compiled into binaries with no entry point at
 * all: they printed nothing, exited zero, and every test pointed at the
 * exported function inside. A function is not a command, and the argument
 * handling between them is exactly where that gap lives.
 */
const tempRoot = temporaryRoots();

async function machine(): Promise<string> {
  const root = await tempRoot('devkit-node-commands-');
  await mkdir(path.join(root, 'etc/stitchdevkit'), { recursive: true });
  return root;
}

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

describe('the command that adopts a store', () => {
  test('an unbound machine with no key named says so and copies nothing', async () => {
    const targetRoot = await machine();
    let printed = '';

    await runNodeOriginReplica({
      args: [],
      platform: 'linux',
      targetRoot,
      write: (value) => {
        printed = value;
      },
    });

    const answer = JSON.parse(printed);
    expect(answer.status).toBe('unbound');
    expect(answer.detail).toContain('--trust-key');
  });

  /**
   * The bootstrap case. A machine with no store cannot be bound to one, so the
   * first adoption has to work before any binding exists — otherwise the only
   * machines that can receive a replica are the ones that already have one.
   */
  test('an unbound machine adopting a tree needs somewhere to put it', async () => {
    const targetRoot = await machine();
    const key = path.join(targetRoot, 'etc/stitchdevkit/origin-public.pem');
    await writeFile(
      key,
      '-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n',
    );

    await expect(
      runNodeOriginReplica({
        args: ['--from', '/srv/staging', '--trust-key', key],
        platform: 'linux',
        targetRoot,
        write: () => undefined,
      }),
    ).rejects.toThrow('--to');
  });

  test('a relative path is refused before anything is read', async () => {
    const targetRoot = await machine();
    const key = path.join(targetRoot, 'etc/stitchdevkit/origin-public.pem');
    await writeFile(
      key,
      '-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n',
    );

    await expect(
      runNodeOriginReplica({
        args: ['--from', 'staging', '--to', '/srv/origin', '--trust-key', key],
        platform: 'linux',
        targetRoot,
        write: () => undefined,
      }),
    ).rejects.toThrow('absolute');
  });

  /* Binding through the installer means recompiling fifteen binaries to write one file. */
  test('binding is available without reinstalling the surface', async () => {
    const targetRoot = await machine();
    const key = path.join(targetRoot, 'etc/stitchdevkit/origin-public.pem');
    await writeFile(
      key,
      '-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n',
    );
    /* No `--from`, so nothing is adopted and nothing is bound either. */
    let printed = '';

    await runNodeOriginReplica({
      args: ['--to', path.join(targetRoot, 'srv/origin'), '--trust-key', key, '--bind'],
      platform: 'linux',
      targetRoot,
      write: (value) => {
        printed = value;
      },
    });

    expect(JSON.parse(printed).status).toBe('read');
    expect(
      await Bun.file(
        path.join(targetRoot, 'etc/stitchdevkit/origin-profile.json'),
      ).exists(),
    ).toBe(false);
  });

  test('with a key and a target it reports what the store holds', async () => {
    const targetRoot = await machine();
    const key = path.join(targetRoot, 'etc/stitchdevkit/origin-public.pem');
    await writeFile(
      key,
      '-----BEGIN PUBLIC KEY-----\nfixture\n-----END PUBLIC KEY-----\n',
    );
    let printed = '';

    await runNodeOriginReplica({
      args: ['--to', path.join(targetRoot, 'srv/origin'), '--trust-key', key],
      platform: 'linux',
      targetRoot,
      write: (value) => {
        printed = value;
      },
    });

    const answer = JSON.parse(printed);
    expect(answer.status).toBe('read');
    expect(answer.freshness.status).toBe('absent');
  });
});
