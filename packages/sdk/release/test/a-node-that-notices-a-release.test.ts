import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { readInstalledAppsVersion } from '../src/node/commands/export-inventory.ts';
import { readNodeEngineFreshness } from '../src/node/update/engine-freshness.ts';
import {
  holdNodeSurface,
  nodeSurfaceHoldPath,
  readNodeSurfaceHold,
  releaseNodeSurfaceHold,
} from '../src/node/update/hold.ts';
import { runNodeOriginReplica } from '../src/node/update/origin-replica-cli.ts';
import {
  nodeSurfaceUpdatePath,
  updateNodeSurface,
} from '../src/node/update/surface-update.ts';
import { renderNodeSurfaceUpdateUnits } from '../src/node/update/surface-update-unit.ts';
import {
  bindUpdateNode,
  createUpdateNode,
  offerUpdateRelease,
  updateNodeLocation,
} from './fixtures/node-update-origin.ts';

/**
 * The thing that was missing entirely.
 *
 * Searched for deliberately across the sources: no timer, no cron, no poller,
 * and the one unit the installer writes is a boot-time oneshot that reconciles
 * targets rather than the surface version. Between boots a node ran no code of
 * ours, so a release could only arrive with a person and an ssh session —
 * eighteen hand-run installs in one day across three nodes, and consumers
 * sitting eight, twelve, nine and twenty-eight minors behind.
 *
 * These tests hold the three rules that shape it: the source is the machine's
 * own signed authority and never the public witness; the version never moves
 * backwards, because a store can be honestly signed and still name something a
 * year old; and an operator can stop it, because a node whose version cannot be
 * pinned is a node nobody can reason about during an incident.
 */

describe('a node that notices a release', () => {
  test('a dangling current link never proves that the offered surface is installed', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '1.0.0' });
    await bindUpdateNode(machine);
    await rm(path.join(machine.libraryRoot, '1.0.0'), { recursive: true });
    let applied = 0;
    await expect(
      updateNodeSurface({
        ...updateNodeLocation(machine),
        apply: async () => {
          applied += 1;
          throw new Error('must not apply');
        },
      }),
    ).rejects.toMatchObject({
      code: 'ENOENT',
      path: path.join(machine.targetRoot, 'usr/local/bin/apps'),
      syscall: 'realpath',
    });
    expect(applied).toBe(0);
    expect(await Bun.file(path.join(machine.libraryRoot, '1.0.0')).exists()).toBe(false);
  });
  test('unreadable installed-version state refuses check and apply without treating corruption as a first install', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);
    const current = path.join(machine.libraryRoot, 'current');
    await rm(current);
    await writeFile(current, 'foreign regular file');
    await expect(readInstalledAppsVersion(machine.libraryRoot)).rejects.toThrow();
    let calls = 0;
    for (const dryRun of [true, false]) {
      const result = await updateNodeSurface({
        ...updateNodeLocation(machine),
        dryRun,
        apply: async () => {
          calls += 1;
          return { ok: true, detail: 'must not run' };
        },
      });
      expect(result).toMatchObject({
        status: 'unavailable',
        installedVersion: null,
        availableVersion: null,
        resolvesFrom: 'nothing',
        hold: null,
        detail: expect.stringMatching(
          /^surface update refused: installed-version-unavailable: .+/,
        ),
      });
    }
    expect(calls).toBe(0);
    expect(await readFile(current, 'utf8')).toBe('foreign regular file');
    expect(await Bun.file(nodeSurfaceUpdatePath(machine.stateRoot)).exists()).toBe(false);
  });
  test('invalid holds refuse before authority materialization and need explicit release', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);
    let calls = 0;
    for (const bytes of [
      '{bad-json',
      '',
      '{}',
      JSON.stringify({ schema: 'node-surface-hold/v99' }),
    ]) {
      await writeFile(nodeSurfaceHoldPath(machine.stateRoot), bytes);
      await expect(readNodeSurfaceHold(machine.stateRoot)).rejects.toThrow(
        'hold-invalid',
      );
      const result = await updateNodeSurface({
        ...updateNodeLocation(machine),
        apply: async () => {
          calls += 1;
          return { ok: true, detail: 'must not run' };
        },
      });
      expect(result).toMatchObject({
        status: 'unavailable',
        resolvesFrom: 'nothing',
        availableVersion: null,
      });
      expect(result.detail).toContain('hold-invalid');
      expect(await readFile(nodeSurfaceHoldPath(machine.stateRoot), 'utf8')).toBe(bytes);
      expect(await releaseNodeSurfaceHold(machine.stateRoot)).toBe(true);
    }
    expect(calls).toBe(0);
    await expect(
      updateNodeSurface({ ...updateNodeLocation(machine), dryRun: true }),
    ).resolves.toMatchObject({ status: 'available' });
  });

  test('nonregular, symlink, oversized and FIFO holds are never absence', async () => {
    const machine = await createUpdateNode('1.0.0');
    const file = nodeSurfaceHoldPath(machine.stateRoot);
    let calls = 0;
    const refusal = async () => {
      await expect(readNodeSurfaceHold(machine.stateRoot)).rejects.toThrow(
        'hold-unavailable',
      );
      await expect(
        updateNodeSurface({
          ...updateNodeLocation(machine),
          apply: async () => {
            calls += 1;
            return { ok: true, detail: 'must not run' };
          },
        }),
      ).resolves.toMatchObject({ status: 'unavailable', availableVersion: null });
      await expect(releaseNodeSurfaceHold(machine.stateRoot)).rejects.toThrow(
        'hold-unavailable',
      );
    };
    await mkdir(file);
    await refusal();
    await rm(file, { recursive: true });
    const target = path.join(machine.root, 'foreign-hold');
    await writeFile(target, 'retained');
    await symlink(target, file);
    await refusal();
    expect(await readFile(target, 'utf8')).toBe('retained');
    await rm(file);
    await writeFile(file, 'x'.repeat(4097));
    await refusal();
    await rm(file);
    if (process.platform !== 'win32') {
      requireProcessSync(['mkfifo', file], process.cwd());
      await refusal();
      await rm(file);
    }
    expect(calls).toBe(0);
    expect(await readNodeSurfaceHold(machine.stateRoot)).toBe(null);
  });

  test('reports all installed-to-authority freshness states without applying an update', async () => {
    const unbound = await createUpdateNode('0.20.0');
    expect(await readNodeEngineFreshness(updateNodeLocation(unbound))).toMatchObject({
      status: 'unbound',
      installedVersion: '0.20.0',
      authorityVersion: null,
    });

    const machine = await createUpdateNode('0.20.0');
    await offerUpdateRelease({ ...machine, version: '0.21.0' });
    await bindUpdateNode(machine);
    expect(await readNodeEngineFreshness(updateNodeLocation(machine))).toMatchObject({
      status: 'behind',
      installedVersion: '0.20.0',
      authorityVersion: '0.21.0',
      authorityRevision: 1,
    });
    await rm(path.join(machine.libraryRoot, 'current'));
    await mkdir(path.join(machine.libraryRoot, '0.21.0'));
    await symlink(
      path.join(machine.libraryRoot, '0.21.0'),
      path.join(machine.libraryRoot, 'current'),
    );
    expect(await readNodeEngineFreshness(updateNodeLocation(machine))).toMatchObject({
      status: 'current',
    });
    await rm(path.join(machine.libraryRoot, 'current'));
    await mkdir(path.join(machine.libraryRoot, '0.22.0'));
    await symlink(
      path.join(machine.libraryRoot, '0.22.0'),
      path.join(machine.libraryRoot, 'current'),
    );
    expect(await readNodeEngineFreshness(updateNodeLocation(machine))).toMatchObject({
      status: 'ahead',
    });
    await rm(machine.publicKeyPath);
    expect(await readNodeEngineFreshness(updateNodeLocation(machine))).toMatchObject({
      status: 'unavailable',
      authorityVersion: null,
    });
    expect(path.basename(await readlink(path.join(machine.libraryRoot, 'current')))).toBe(
      '0.22.0',
    );
  });

  /**
   * The rule that rules out the easy design. Every machine in the measured
   * fleet was unbound, so "fall back to the mirror" would have made the witness
   * the update source for the entire fleet on the day this shipped.
   */
  test('an unbound node updates from nothing and says why', async () => {
    const machine = await createUpdateNode('0.20.0');

    const result = await updateNodeSurface(updateNodeLocation(machine));

    expect(result.status).toBe('unbound');
    expect(result.resolvesFrom).toBe('public-mirror');
    expect(result.installedVersion).toBe('0.20.0');
    expect(result.availableVersion).toBe(null);
    expect(result.detail).toContain('no authority');
  });

  test('a bound node whose authority offers the installed version is current', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '1.0.0' });
    await bindUpdateNode(machine);

    let verifiedVersion: string | undefined;
    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      verify: async ({ version }) => {
        verifiedVersion = version;
        return {
          version,
          planeVersion: version,
          resident: 'not-declared',
          inventory: { outcome: 'ok', errors: 0 },
        };
      },
    });

    expect(result.status).toBe('current');
    expect(result.availableVersion).toBe('1.0.0');
    expect(result.resolvesFrom).toBe('signed-origin');
    expect(verifiedVersion).toBe('1.0.0');
  });

  /**
   * The measured shape: a store that is complete, honestly signed by the right
   * key, and twenty-eight minors behind the node reading it.
   */
  test('an authority offering less than what is installed never installs it', async () => {
    const machine = await createUpdateNode('2.0.0');
    await offerUpdateRelease({ ...machine, version: '1.0.0' });
    await bindUpdateNode(machine);

    const result = await updateNodeSurface(updateNodeLocation(machine));

    expect(result.status).toBe('origin-behind');
    expect(result.installedVersion).toBe('2.0.0');
    expect(result.availableVersion).toBe('1.0.0');
    expect(result.detail).toContain('behind');
  });

  test('a check reports the available version without installing it', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);
    let applied = false;

    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      dryRun: true,
      apply: async () => {
        applied = true;
        return { ok: true, detail: 'must not run' };
      },
    });

    expect(result.status).toBe('available');
    expect(result.availableVersion).toBe('2.0.0');
    expect(applied).toBe(false);
  });

  test('a newer version is materialized from the authority and installed', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);
    let sawSuite: string[] = [];

    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      now: new Date('2026-08-26T00:00:00.000Z'),
      verify: async ({ version }) => ({
        version,
        planeVersion: version,
        resident: 'not-declared',
        inventory: { outcome: 'ok', errors: 0 },
      }),
      apply: async (input) => {
        sawSuite = [...(await Array.fromAsync(new Bun.Glob('*').scan(input.suiteRoot)))];
        /* Standing in for the installer: move the surface the way it would. */
        await mkdir(path.join(machine.libraryRoot, input.version), { recursive: true });
        await rm(path.join(machine.libraryRoot, 'current'), { force: true });
        await symlink(
          path.join(machine.libraryRoot, input.version),
          path.join(machine.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'installed' };
      },
    });

    expect(result.status).toBe('updated');
    expect(result.installedVersion).toBe('2.0.0');
    /* The bytes came from the signed store, not from a download. */
    expect(sawSuite).toHaveLength(3);
    expect(sawSuite).toContain('stitchdevkit-2.0.0.tgz');
    const recorded = JSON.parse(
      await readFile(nodeSurfaceUpdatePath(machine.stateRoot), 'utf8'),
    );
    expect(recorded.status).toBe('updated');
    expect(recorded.checkedAt).toBe('2026-08-26T00:00:00.000Z');
  });

  test('an install that fails leaves the node on what it had', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);

    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      apply: async () => ({ ok: false, detail: 'the registry refused' }),
    });

    expect(result.status).toBe('failed');
    expect(result.detail).toContain('registry refused');
    expect(result.installedVersion).toBe('1.0.0');
  });

  /**
   * The installer reporting success is not the surface having moved. A zero
   * exit code from a subprocess is the weakest evidence in the whole path, so
   * what decides is reading the link back.
   */
  test('an installer that claims success without moving the surface is a failure', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);

    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      apply: async () => ({ ok: true, detail: 'claimed' }),
    });

    expect(result.status).toBe('failed');
    expect(result.detail).toContain('reported success');
    expect(result.installedVersion).toBe('1.0.0');
  });

  test('a hold stops the update and outlives the process', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);
    await holdNodeSurface({
      stateRoot: machine.stateRoot,
      reason: 'incident 4711 under investigation',
      version: '1.0.0',
      now: new Date('2026-08-26T00:00:00.000Z'),
    });

    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      apply: async () => ({ ok: true, detail: 'must not run' }),
    });

    expect(result.status).toBe('held');
    expect(result.detail).toContain('incident 4711');
    expect(result.hold?.heldAt).toBe('2026-08-26T00:00:00.000Z');
  });

  test('releasing the hold lets the next check proceed', async () => {
    const machine = await createUpdateNode('1.0.0');
    await offerUpdateRelease({ ...machine, version: '2.0.0' });
    await bindUpdateNode(machine);
    await holdNodeSurface({
      stateRoot: machine.stateRoot,
      reason: 'pinned',
      version: null,
    });

    expect(await releaseNodeSurfaceHold(machine.stateRoot)).toBe(true);
    expect(await readNodeSurfaceHold(machine.stateRoot)).toBe(null);
    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      dryRun: true,
    });
    expect(result.status).toBe('available');
    /* Releasing a hold that is not there is not an error, and says so. */
    expect(await releaseNodeSurfaceHold(machine.stateRoot)).toBe(false);
  });

  test('a bound node whose store cannot answer is unavailable, not unbound', async () => {
    const machine = await createUpdateNode('1.0.0');
    await mkdir(machine.originRoot, { recursive: true });
    await bindUpdateNode(machine);

    const result = await updateNodeSurface(updateNodeLocation(machine));

    expect(result.status).toBe('unavailable');
    expect(result.resolvesFrom).toBe('signed-origin');
  });
});

/**
 * Getting a machine its store and its authority in one step.
 *
 * Binding through the installer means recompiling fifteen standalone binaries —
 * minutes on a small node — in order to write one small file, and a mechanism
 * that expensive is one an operator postpones. Every machine in the measured
 * fleet was unbound, which is what postponing it looks like.
 */
describe('a machine that receives a store and adopts it', () => {
  test('adoption binds the machine and the update then has an authority', async () => {
    const machine = await createUpdateNode('1.0.0');
    const delivered = path.join(machine.root, 'delivered');
    await offerUpdateRelease({
      root: machine.root,
      originRoot: delivered,
      privateKeyPem: machine.privateKeyPem,
      publicKeyPem: machine.publicKeyPem,
      version: '2.0.0',
    });
    let printed = '';

    await runNodeOriginReplica({
      args: [
        '--from',
        delivered,
        '--to',
        machine.originRoot,
        '--trust-key',
        machine.publicKeyPath,
        '--bind',
      ],
      platform: 'linux',
      targetRoot: machine.targetRoot,
      write: (value) => {
        printed = value;
      },
    });

    const answer = JSON.parse(printed);
    expect(answer.status).toBe('replicated');
    expect(answer.binding.status).toBe('bound');
    /* And the node that had no authority a moment ago now has one to update from. */
    const result = await updateNodeSurface({
      ...updateNodeLocation(machine),
      dryRun: true,
    });
    expect(result.status).toBe('available');
    expect(result.availableVersion).toBe('2.0.0');
  });

  /* The same refusal the installer applies, in the cheaper place. */
  test('adopting a store that offers less than the node runs does not bind it', async () => {
    const machine = await createUpdateNode('9.0.0');
    const delivered = path.join(machine.root, 'delivered');
    await offerUpdateRelease({
      root: machine.root,
      originRoot: delivered,
      privateKeyPem: machine.privateKeyPem,
      publicKeyPem: machine.publicKeyPem,
      version: '2.0.0',
    });

    await expect(
      runNodeOriginReplica({
        args: [
          '--from',
          delivered,
          '--to',
          machine.originRoot,
          '--trust-key',
          machine.publicKeyPath,
          '--bind',
        ],
        platform: 'linux',
        targetRoot: machine.targetRoot,
        write: () => undefined,
      }),
    ).rejects.toThrow('behind');
  });
});

/**
 * A timer, not a daemon. Nothing of ours lives between calls on a node, and the
 * recorded decision is that boot reconciliation stays a oneshot over init
 * rather than becoming a new application daemon — so what wakes up has to be
 * the init system itself.
 */
describe('what wakes up on the node', () => {
  test('the unit is a oneshot the timer starts, not a resident process', () => {
    const units = renderNodeSurfaceUpdateUnits({ binRoot: '/usr/local/bin' });

    expect(units.service).toContain('Type=oneshot');
    expect(units.service).not.toContain('Restart=always');
    expect(units.service).toContain('ExecStart=/usr/local/bin/node-surface-update');
    expect(units.timer).toContain('Unit=stitchdevkit-apps-update.service');
    expect(units.timer).toContain('WantedBy=timers.target');
  });

  /* A fleet that all wakes on the same second compiles the same surface at once. */
  test('the timer is spread out and catches up after downtime', () => {
    const units = renderNodeSurfaceUpdateUnits({ binRoot: '/usr/local/bin' });

    expect(units.timer).toContain('RandomizedDelaySec=');
    expect(units.timer).toContain('Persistent=true');
    expect(units.timer).toContain('OnUnitActiveSec=900s');
  });

  /**
   * Compiling fifteen binaries on a small node is minutes; systemd's default
   * start timeout would kill it partway and report a failure that did not
   * happen. The bound stands above the longest apply the operation deadline
   * admits; `node-update-operation-budget.test.ts` holds that sum.
   */
  test('the unit allows the install the time it actually takes', () => {
    const units = renderNodeSurfaceUpdateUnits({ binRoot: '/usr/local/bin' });

    expect(units.service).toContain('TimeoutStartSec=5100');
    expect(units.service).toContain('TimeoutStopSec=1140');
  });

  test('a declared interval is the interval the timer uses', () => {
    const units = renderNodeSurfaceUpdateUnits({
      binRoot: '/usr/local/bin',
      intervalSeconds: 60,
    });

    expect(units.timer).toContain('OnUnitActiveSec=60s');
  });
});
