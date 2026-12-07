import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_COMMANDS,
  nodeMutatingCommandNames,
  nodeReadCommandNames,
} from '../src/node/commands/commands.ts';
import {
  readInstalledAppsVersion,
  readNodeExportInventory,
} from '../src/node/commands/export-inventory.ts';
import { readNodePlane } from '../src/node/read/plane-read.ts';
import { CURRENT_NODE_SURFACE } from '../src/node/update/surface.ts';
import { restoreSealedFixtureDirectories } from './fixtures/sealed-fixture.ts';

const tempRoot = temporaryRoots({ beforeRemoval: restoreSealedFixtureDirectories });

async function binRoot(installed: readonly string[]): Promise<string> {
  const root = await tempRoot('devkit-exports-');
  const bin = path.join(root, 'bin');
  const library = path.join(root, 'lib');
  await mkdir(bin, { recursive: true });
  await mkdir(library, { recursive: true });
  for (const command of installed) {
    const real = path.join(library, command);
    await writeFile(real, '#!/bin/sh\nexit 0\n');
    await chmod(real, 0o755);
    await symlink(real, path.join(bin, command));
  }
  return bin;
}

/**
 * A lane that was installed and answering read, from outside, as a lane that
 * did not exist.
 *
 * The transport refused the caller by policy, and a refusal by policy is
 * indistinguishable from a node with nothing to offer unless somebody with a
 * shell goes and looks. Measured on a live node: four export commands installed
 * and returning real records, an allowlist naming one unrelated command, and
 * the consumer concluding the feed was unimplemented.
 *
 * Authorizing a remote caller stays outside this project — the allowlist
 * belongs to the transport, and writing into another system's configuration is
 * the shape refused everywhere else here. What belongs here is not being silent
 * about what this node offers.
 */
describe('a node says what it exports', () => {
  test('an installed command is reported with what it resolves to', async () => {
    const bin = await binRoot(['node-release-runs-read']);

    const inventory = await readNodeExportInventory(bin);
    const entry = inventory.entries.find(
      (candidate) => candidate.command === 'node-release-runs-read',
    );

    expect(entry?.status).toBe('installed');
    expect(entry?.effect).toBe('read');
    expect(entry?.target).toContain('node-release-runs-read');
  });

  test('a command that is not there is missing, not silently absent', async () => {
    const bin = await binRoot([]);

    const inventory = await readNodeExportInventory(bin);

    expect(inventory.entries.every((entry) => entry.status === 'missing')).toBe(true);
    expect(inventory.entries).toHaveLength(Object.keys(NODE_COMMANDS).length);
  });

  /* Something at the path that cannot be run is a different problem from absence. */
  test('a path holding something unrunnable is named as unusable', async () => {
    const bin = await binRoot([]);
    await writeFile(path.join(bin, 'node-locator-read'), 'not an executable');

    const inventory = await readNodeExportInventory(bin);
    const entry = inventory.entries.find(
      (candidate) => candidate.command === 'node-locator-read',
    );

    expect(entry?.status).toBe('unusable');
  });

  /* A dangling link has nothing to run, and still says where it pointed. */
  test('a dangling symlink reads as missing and keeps its target', async () => {
    const bin = await binRoot([]);
    await symlink(
      path.join(bin, 'gone'),
      path.join(bin, 'node-observation-sources-read'),
    );

    const inventory = await readNodeExportInventory(bin);
    const entry = inventory.entries.find(
      (candidate) => candidate.command === 'node-observation-sources-read',
    );

    expect(entry?.status).toBe('missing');
    expect(entry?.target).toContain('gone');
  });

  /**
   * The half an operator actually needs: which names to authorize, and which
   * must never be authorized for a reader. `deployment-retire` and
   * `deployment-register` change what the node owns.
   */
  test('the read set excludes every command that changes the node', () => {
    expect(nodeReadCommandNames()).toContain('node-release-runs-read');
    expect(nodeReadCommandNames()).not.toContain('deployment-retire');
    expect(nodeReadCommandNames()).not.toContain('deployment-register');
    /* Sealing what a journal lost moves the node's checkpoint of it. */
    expect(nodeReadCommandNames()).not.toContain('observation-journal-reseal');
    /* Clearing a stale run changes the node, so it is never in a read allowlist. */
    expect(nodeReadCommandNames()).not.toContain('node-abandoned-runs');
    expect(nodeReadCommandNames()).toContain('node-observation-sources-read');
    /*
     * The ledger's reader is a read, and its writer is not. They were one name
     * with a `--read` switch, which meant the only way to authorize the read
     * was to hand out the write — so the run was recorded and nobody could be
     * shown it.
     */
    expect(nodeReadCommandNames()).toContain('publication-runs-read');
    expect(nodeReadCommandNames()).not.toContain('publication-observe');
    /* Installing a surface is one of the strongest mutations here. */
    expect(nodeReadCommandNames()).not.toContain('node-surface-update');
    /* Publishing a declaration writes two files and edits the node's wire config. */
    expect(nodeReadCommandNames()).not.toContain('node-service-declare');
    expect(nodeReadCommandNames()).not.toContain('node-service-withdraw');
    /* Declaring units rewrites what this node attributes to a product. */
    expect(nodeReadCommandNames()).not.toContain('node-unit-declare');
    /* Writing node policy changes the machine's run-envelope, release-memory and run-priorities files. */
    expect(nodeReadCommandNames()).not.toContain('node-policy');
    expect(nodeReadCommandNames()).not.toContain('node-workload-run');
    /* A baseline and a log reset are root writes: never part of a remote reader's allowlist. */
    expect(nodeReadCommandNames()).not.toContain('node-epoch');
    /* Rotating logs is a root write too. */
    expect(nodeReadCommandNames()).not.toContain('node-log-rotate');
    expect(nodeReadCommandNames()).toContain('node-release-gc-status');
    expect(nodeReadCommandNames()).toContain('node-stand-pauses-read');
    expect(nodeReadCommandNames()).toContain('node-wire-service-status');
    expect(nodeReadCommandNames()).not.toContain('devkit-dev');
    expect(nodeMutatingCommandNames()).toEqual([
      'deployment-register',
      'deployment-retire',
      'devkit',
      'devkit-dev',
      'node-abandoned-runs',
      'node-dev-stand',
      'node-epoch',
      'node-log-rotate',
      'node-policy',
      'node-service-declare',
      'node-service-withdraw',
      'node-surface-update',
      'node-unit-declare',
      'node-workload-run',
      'observation-journal-reseal',
      'publication-candidate',
      'publication-observe',
    ]);
  });

  test('every declared command states whether it changes the node', () => {
    for (const entry of Object.values(NODE_COMMANDS)) {
      expect(['read', 'mutate']).toContain(entry.effect);
    }
  });
});

/**
 * The surface answered "which contract" and never "which commands", so the
 * question a blocked consumer actually has had no answer anywhere on the node.
 */
describe('the surface answer carries the inventory', () => {
  test('a surface read names what the node exports', async () => {
    const bin = await binRoot(['node-release-runs-read']);
    const stateRoot = await tempRoot('devkit-surface-state-');
    /* Read by the same reader `node-plane-read` serves, not by a command. */
    const plane = await readNodePlane({
      stateRoot,
      binRoot: bin,
      libraryRoot: stateRoot,
      freshness: async () => {
        throw new Error('unresolvable');
      },
    });

    expect(plane.exports.schema).toBe('node-export-inventory/v1');
    expect(plane.exports.readCommands).toContain('node-release-runs-read');
  });
});

/**
 * The node knew which build it was running and never said it.
 *
 * Measured across a fleet by hand: three different versions on three nodes,
 * thirteen minor releases between the oldest and the newest, and the only way
 * to learn it was `ls` on each machine — so every fix reached a consumer
 * through a manual reinstall nobody was told to perform. The surface answer
 * carried the contract version, which is what a project needs in order to run;
 * the build is what an operator needs in order to see that a node is behind.
 */
describe('a node says which build of the surface it runs', () => {
  test('the current link is the answer', async () => {
    const root = await tempRoot('devkit-build-');
    await mkdir(path.join(root, '0.32.0'), { recursive: true });
    await symlink(path.join(root, '0.32.0'), path.join(root, 'current'));

    expect(await readInstalledAppsVersion(root)).toBe('0.32.0');
  });

  /* A node whose link is missing is not a node at version zero. */
  test('an unresolvable link is null, never a guess', async () => {
    const root = await tempRoot('devkit-build-missing-');

    expect(await readInstalledAppsVersion(root)).toBeNull();
  });

  test('a link pointing at something that is not a version is null', async () => {
    const root = await tempRoot('devkit-build-odd-');
    await mkdir(path.join(root, 'staging'), { recursive: true });
    await symlink(path.join(root, 'staging'), path.join(root, 'current'));

    expect(await readInstalledAppsVersion(root)).toBeNull();
  });

  test('a version prefix and a corrupt current entry are not an installed version', async () => {
    const root = await tempRoot('devkit-build-corrupt-');
    await symlink('1.2.3-unverified', path.join(root, 'current'));
    expect(await readInstalledAppsVersion(root)).toBeNull();
    await rm(path.join(root, 'current'));
    await mkdir(path.join(root, 'current'));
    await expect(readInstalledAppsVersion(root)).rejects.toThrow();
  });

  test('a surface read carries the build beside the contract', async () => {
    const bin = await binRoot(['node-release-runs-read']);
    const library = await tempRoot('devkit-build-answer-');
    await mkdir(path.join(library, '0.33.0'), { recursive: true });
    await symlink(path.join(library, '0.33.0'), path.join(library, 'current'));
    const stateRoot = await tempRoot('devkit-build-state-');
    const plane = await readNodePlane({
      stateRoot,
      binRoot: bin,
      libraryRoot: library,
      freshness: async () => {
        throw new Error('unresolvable');
      },
    });

    expect(plane.version).toBe('0.33.0');
  });

  /**
   * The inventory is additive behaviour, which is exactly what the surface
   * minor is for. Shipping it without moving the minor left an older node
   * answering the same schema name with the same status and no inventory in it,
   * so a consumer that asked and got an answer could not tell "older than the
   * field" from "nothing to report".
   */
  test('the surface minor names the version that answers an inventory', () => {
    expect(CURRENT_NODE_SURFACE.minor).toBeGreaterThanOrEqual(2);
  });
});
