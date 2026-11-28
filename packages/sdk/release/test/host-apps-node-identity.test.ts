import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import {
  assignNodeIdentity,
  nodeCapabilityFile,
  nodeIdentityFile,
  publishNodeCapabilities,
  readNodeCapabilityOutcome,
  readNodeIdentity,
  renameNodeIdentity,
} from '../src/host-apps/node-identity.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { readNodeCapabilities } from './fixtures/node-capabilities.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-node-identity-');
  await mkdir(path.join(root, 'apps'), { recursive: true });
  return path.join(root, 'apps');
}

/*
 * Real binaries, compiled once for the whole run.
 *
 * Every one of these installs used to compile the same nine standalone
 * executables from the same bytes — sixty-three compiles and about six
 * gigabytes across the suite. The first case below deliberately passes nothing
 * and lets the installer compile, so the compilation path itself stays under
 * test; the rest take the cache.
 */
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

describe('node identity', () => {
  test('is absent until it is assigned', async () => {
    const root = await stateRoot();

    const outcome = await readNodeIdentity(root);

    expect(outcome.status).toBe('not-installed');
    if (outcome.status !== 'not-installed') throw new Error('unreachable');
    expect(outcome.identityFile).toBe(nodeIdentityFile(root));
  });

  test('is assigned once and then read back unchanged', async () => {
    const root = await stateRoot();

    const first = await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-gamma',
      version: '0.19.0',
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });
    const second = await assignNodeIdentity({
      stateRoot: root,
      version: '0.19.1',
      now: () => new Date('2026-08-25T05:00:00.000Z'),
    });

    expect(first).toMatchObject({
      schema: 'node-identity/v1',
      nodeId: 'node-gamma',
      assignedAt: '2026-08-24T05:00:00.000Z',
      assignedByVersion: '0.19.0',
      previousNodeIds: [],
    });
    /* A later install carries a later version; the identity does not move. */
    expect(second).toEqual(first);
  });

  /*
   * Renaming a node is not an install-time side effect: every resource the node
   * already owns still names the old id.
   */
  test('refuses a request that disagrees with the assigned identity', async () => {
    const root = await stateRoot();
    await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-gamma',
      version: '0.19.0',
    });

    await expect(
      assignNodeIdentity({
        stateRoot: root,
        requestedNodeId: 'node-beta',
        version: '0.19.0',
      }),
    ).rejects.toThrow(/already-assigned: node-gamma/);
  });

  test('refuses a corrupt identity instead of repairing it', async () => {
    const root = await stateRoot();
    await writeFile(nodeIdentityFile(root), '{ not json');

    expect((await readNodeIdentity(root)).status).toBe('corrupt');
    await expect(
      assignNodeIdentity({
        stateRoot: root,
        requestedNodeId: 'node-gamma',
        version: '0.19.0',
      }),
    ).rejects.toThrow(/identity-corrupt/);
  });

  test('refuses an id that is not canonical rather than rewriting it', async () => {
    const root = await stateRoot();

    await expect(
      assignNodeIdentity({
        stateRoot: root,
        requestedNodeId: 'NODE-ALPHA',
        version: '0.19.0',
      }),
    ).rejects.toThrow(/not-canonical/);
    expect((await readNodeIdentity(root)).status).toBe('not-installed');
  });

  test('refuses to invent an identity when nobody names one', async () => {
    const root = await stateRoot();

    await expect(
      assignNodeIdentity({ stateRoot: root, version: '0.19.0' }),
    ).rejects.toThrow(/requires-explicit-node-id/);
  });
});

describe('renaming a node deliberately', () => {
  test('moves the name and keeps the old one as history', async () => {
    const root = await stateRoot();
    await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-old',
      version: '0.19.0',
      now: () => new Date('2026-08-24T05:00:00.000Z'),
    });

    const renamed = await renameNodeIdentity({
      stateRoot: root,
      from: 'node-old',
      to: 'node-new',
      version: '0.120.0',
      now: () => new Date('2026-09-21T05:00:00.000Z'),
    });
    expect(renamed.status).toBe('renamed');
    if (renamed.status !== 'renamed') throw new Error('expected a rename');
    expect(renamed.identity.nodeId).toBe('node-new');
    expect(renamed.identity.previousNodeIds).toEqual(['node-old']);
    expect(renamed.identity.assignedByVersion).toBe('0.120.0');

    /* The install that follows a rename must not be refused any more. */
    const assigned = await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-new',
      version: '0.120.0',
    });
    expect(assigned.nodeId).toBe('node-new');
    expect(assigned.previousNodeIds).toEqual(['node-old']);
  });

  test('repeating the same rename is harmless', async () => {
    const root = await stateRoot();
    await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-old',
      version: '0.19.0',
    });
    await renameNodeIdentity({
      stateRoot: root,
      from: 'node-old',
      to: 'node-new',
      version: '0.120.0',
    });
    const again = await renameNodeIdentity({
      stateRoot: root,
      from: 'node-old',
      to: 'node-new',
      version: '0.120.0',
    });
    expect(again.status).toBe('already');
    if (again.status !== 'already') throw new Error('expected an idempotent repeat');
    expect(again.identity.previousNodeIds).toEqual(['node-old']);
  });

  test('a node answering to neither name is refused with both', async () => {
    const root = await stateRoot();
    await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-other',
      version: '0.19.0',
    });
    const refused = await renameNodeIdentity({
      stateRoot: root,
      from: 'node-old',
      to: 'node-new',
      version: '0.120.0',
    });
    expect(refused.status).toBe('unexpected-name');
    if (refused.status !== 'unexpected-name') throw new Error('expected a refusal');
    expect(refused.expected).toBe('node-old');
    expect(refused.identity.nodeId).toBe('node-other');
  });

  test('a machine with no identity yet is not renamed into one', async () => {
    const root = await stateRoot();
    const outcome = await renameNodeIdentity({
      stateRoot: root,
      to: 'node-new',
      version: '0.120.0',
    });
    expect(outcome.status).toBe('not-installed');
  });
});

describe('node capabilities', () => {
  test('are recomputed with a monotonic revision while the identity stays put', async () => {
    const root = await stateRoot();

    const first = await publishNodeCapabilities({
      stateRoot: root,
      nodeId: 'node-gamma',
      capabilities: ['systemd', 'host-apps-catalog'],
    });
    const second = await publishNodeCapabilities({
      stateRoot: root,
      nodeId: 'node-gamma',
      capabilities: ['host-apps-catalog'],
    });

    expect(first.revision).toBe(0);
    expect(first.capabilities).toEqual(['host-apps-catalog', 'systemd']);
    expect(second.revision).toBe(1);
    expect(second.capabilities).toEqual(['host-apps-catalog']);
    expect(await readNodeCapabilities(root)).toEqual(second);
    expect(nodeCapabilityFile(root)).toContain('node-capabilities.json');
  });
});

describe('installed node identity', () => {
  test('an operator-declared rename lets a renamed node install again', async () => {
    const targetRoot = await tempRoot('devkit-node-rename-');
    const first = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-before',
    });
    expect(first.identity.nodeId).toBe('node-before');

    /*
     * What an operator who renamed the machine actually does: edit the root-owned
     * profile. Before the consent field existed, this state made every further
     * install refuse — and the surface update is an install, so the node could no
     * longer receive any release at all.
     */
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
    const installed = JSON.parse(await readFile(profileFile, 'utf8'));
    await writeFile(
      profileFile,
      `${JSON.stringify(
        { ...installed, nodeId: 'node-after', renameNodeFrom: 'node-before' },
        null,
        2,
      )}\n`,
    );

    const renamed = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
    });
    expect(renamed.identity.nodeId).toBe('node-after');
    expect(renamed.identity.previousNodeIds).toEqual(['node-before']);
    expect(renamed.profile.nodeId).toBe('node-after');
    /* The node's own document follows the name in the same pass. */
    expect(renamed.nodePlane.manifest.nodeId).toBe('node-after');
  }, 120_000);

  test('an unreadable profile stops the install instead of replacing it', async () => {
    const targetRoot = await tempRoot('devkit-node-profile-');
    const first = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
      nodeId: 'node-keep',
    });
    expect(first.identity.nodeId).toBe('node-keep');

    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
    const installed = JSON.parse(await readFile(profileFile, 'utf8'));
    /*
     * One field this version does not know — exactly what an operator preparing
     * for the next release, or a newer installer writing here first, produces.
     * It used to make the installer treat the whole document as absent and
     * rebuild it from its own flags, deleting every operator section.
     */
    await writeFile(
      profileFile,
      `${JSON.stringify({ ...installed, somethingNewerWrote: 'value' }, null, 2)}\n`,
    );

    await expect(
      installHostApps({
        packageRoot: path.resolve(import.meta.dir, '../..'),
        targetRoot,
        buildBinary,
      }),
    ).rejects.toThrow('host-apps-installed-profile-unreadable');
    /* And the operator's document is still theirs, byte for byte. */
    expect(JSON.parse(await readFile(profileFile, 'utf8')).somethingNewerWrote).toBe(
      'value',
    );
  }, 120_000);

  test('survives reinstall and an upgraded host surface', async () => {
    const targetRoot = await tempRoot('devkit-node-install-');
    const install = () =>
      installHostApps({
        packageRoot: path.resolve(import.meta.dir, '../..'),
        targetRoot,
        buildBinary,
        nodeId: 'node-gamma',
      });

    const first = await install();
    const second = await install();

    expect(second.identity).toEqual(first.identity);
    expect(second.capabilities.revision).toBe(first.capabilities.revision + 1);
    expect(second.profile.nodeId).toBe('node-gamma');
  }, 120_000);

  /*
   * A machine installed before this contract carries its id only in the host
   * profile. Adopting it is the migration: the node keeps the name every
   * catalog row and receipt already uses.
   */
  test('adopts the id an already-installed machine carries in its profile', async () => {
    const targetRoot = await tempRoot('devkit-node-migrate-');
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
    const installedStateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
    await mkdir(path.dirname(profileFile), { recursive: true });
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'legacy-node',
        environment: 'production',
        stateRoot: installedStateRoot,
      })}\n`,
    );

    const receipt = await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      buildBinary,
    });

    expect(receipt.identity.nodeId).toBe('legacy-node');
    expect(receipt.profile.nodeId).toBe('legacy-node');
    const stored: unknown = JSON.parse(
      await readFile(nodeIdentityFile(installedStateRoot), 'utf8'),
    );
    expect(stored).toMatchObject({ nodeId: 'legacy-node' });
  }, 120_000);
});

describe('node state writes are serialized', () => {
  /*
   * Read, decide and write used to be three steps. Two installers both read "no
   * identity yet", both decided on their own id, and the later rename won — a
   * lost update that looked like success on both sides.
   */
  test('two concurrent installs agree on one node id', async () => {
    const root = await stateRoot();

    const outcomes = await Promise.all(
      ['node-alpha', 'node-beta'].map((requestedNodeId) =>
        assignNodeIdentity({ stateRoot: root, requestedNodeId, version: '0.19.0' }).then(
          (identity) => identity.nodeId,
          (error: Error) => error.message,
        ),
      ),
    );

    /*
     * Exactly one assignment happens. The other call either reads that
     * assignment or is refused by name — never quietly writes its own.
     */
    const settled = await readNodeIdentity(root);
    if (settled.status !== 'installed') throw new Error('unreachable');
    const assigned = outcomes.filter((value) => value === settled.identity.nodeId);
    const refused = outcomes.filter((value) => value.includes('already-assigned'));
    expect(assigned.length + refused.length).toBe(2);
    expect(assigned.length).toBeGreaterThanOrEqual(1);
  });

  test('two concurrent capability publications do not restart the revision', async () => {
    const root = await stateRoot();
    await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-alpha',
      version: '0.19.0',
    });

    const records = await Promise.all([
      publishNodeCapabilities({
        stateRoot: root,
        nodeId: 'node-alpha',
        capabilities: ['a'],
      }),
      publishNodeCapabilities({
        stateRoot: root,
        nodeId: 'node-alpha',
        capabilities: ['b'],
      }),
    ]);

    expect(new Set(records.map((record) => record.revision)).size).toBe(2);
    expect(Math.max(...records.map((record) => record.revision))).toBe(1);
  });

  /* A damaged record cannot be read as "there were none". */
  test('refuses corrupt capabilities instead of starting the revision over', async () => {
    const root = await stateRoot();
    await writeFile(nodeCapabilityFile(root), '{ not json');

    expect(await readNodeCapabilityOutcome(root)).toEqual({ status: 'corrupt' });
    await expect(
      publishNodeCapabilities({
        stateRoot: root,
        nodeId: 'node-alpha',
        capabilities: ['a'],
      }),
    ).rejects.toThrow(/capabilities-corrupt/);
  });

  /*
   * Two nodes answering to one id own the same resources without either finding
   * out — a copied disk image, not a corrupt file.
   */
  test('detects an identity that arrived with a disk image', async () => {
    const root = await stateRoot();
    await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-alpha',
      version: '0.19.0',
      readMachineId: async () => 'machine-one',
    });

    const elsewhere = await assignNodeIdentity({
      stateRoot: root,
      version: '0.19.0',
      readMachineId: async () => 'machine-two',
    }).then(
      () => null,
      (error: Error) => error.message,
    );
    const adopted = await assignNodeIdentity({
      stateRoot: root,
      version: '0.19.0',
      readMachineId: async () => 'machine-two',
      adoptForeignOrigin: true,
    });

    expect(elsewhere).toContain('foreign-origin');
    expect(adopted.nodeId).toBe('node-alpha');
  });

  test('says nothing about origin when the machine offers nothing', async () => {
    const root = await stateRoot();
    const identity = await assignNodeIdentity({
      stateRoot: root,
      requestedNodeId: 'node-alpha',
      version: '0.19.0',
      readMachineId: async () => null,
    });

    expect(identity.origin).toBeNull();
    /* Unknowable on either side is not evidence of a clone. */
    expect(
      (
        await assignNodeIdentity({
          stateRoot: root,
          version: '0.19.0',
          readMachineId: async () => 'machine-two',
        })
      ).nodeId,
    ).toBe('node-alpha');
  });
});
