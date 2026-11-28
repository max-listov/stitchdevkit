import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, readlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runInstalledReleaseLogRead } from '../scripts/release-log-read-cli.ts';
import { runInstalledReleaseObservationRead } from '../scripts/release-observation-read-cli.ts';
import {
  installReleaseOwnerCommands,
  RELEASE_OWNER_COMMAND_SOURCES,
} from '../scripts/release-owner-install.ts';
import { runInstalledReleaseReceiptRead } from '../scripts/release-receipt-read-cli.ts';
import type { runReleaseTransactionObservationCli } from '../scripts/release-transaction-observation.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('DEV owner observation command installation', () => {
  test('binds every installed name to one fixed reader command', async () => {
    const calls: string[] = [];
    const run: typeof runReleaseTransactionObservationCli = async (command, args) => {
      calls.push(`${command}:${args.join(',')}`);
    };
    await runInstalledReleaseObservationRead({ args: ['--limit', '1'], run });
    await runInstalledReleaseReceiptRead({ args: ['--cursor', 'receipt'], run });
    await runInstalledReleaseLogRead({ args: ['--cursor', 'log'], run });
    expect(calls).toEqual([
      'read:--limit,1',
      'receipt-read:--cursor,receipt',
      'log-read:--cursor,log',
    ]);
  });

  test('publishes one immutable version with only the owner commands', async () => {
    const root = await tempRoot('devkit-owner-install-');
    const repositoryRoot = path.join(root, 'repository');
    const targetRoot = path.join(root, 'host');
    await mkdir(path.join(repositoryRoot, 'scripts'), { recursive: true });
    await writeFile(
      path.join(repositoryRoot, 'package.json'),
      `${JSON.stringify({ version: '7.8.9' })}\n`,
    );
    let builds = 0;
    const buildBinary = async (source: string, destination: string) => {
      builds += 1;
      await writeFile(
        destination,
        `#!/usr/bin/env bun\nconsole.log(${JSON.stringify(path.basename(source))});\n`,
      );
      await chmod(destination, 0o755);
    };

    const receipt = await installReleaseOwnerCommands({
      repositoryRoot,
      targetRoot,
      buildBinary,
    });
    expect(receipt).toEqual({
      schema: 'release-owner-command-install-receipt/v2',
      version: '7.8.9',
      previousVersion: null,
      reclaimedGenerations: [],
      commands: {
        'stitchdevkit-release-operator': path.join(
          targetRoot,
          'usr/local/bin/stitchdevkit-release-operator',
        ),
        'stitchdevkit-release-observation-read': path.join(
          targetRoot,
          'usr/local/bin/stitchdevkit-release-observation-read',
        ),
        'stitchdevkit-release-receipt-read': path.join(
          targetRoot,
          'usr/local/bin/stitchdevkit-release-receipt-read',
        ),
        'stitchdevkit-release-log-read': path.join(
          targetRoot,
          'usr/local/bin/stitchdevkit-release-log-read',
        ),
      },
    });
    const libraryRoot = path.join(
      targetRoot,
      'usr/local/lib/stitchdevkit/release-observation',
    );
    expect(await readlink(path.join(libraryRoot, 'current'))).toBe(
      path.join(libraryRoot, '7.8.9'),
    );
    for (const [name, executable] of Object.entries(receipt.commands)) {
      expect(await readlink(executable)).toBe(path.join(libraryRoot, 'current', name));
      const { exitCode, stdout } = await runProcess([executable], process.cwd());
      expect(exitCode).toBe(0);
      const declared = RELEASE_OWNER_COMMAND_SOURCES.find((entry) => entry.name === name);
      if (!declared) throw new Error(`undeclared installed command: ${name}`);
      expect(stdout.trim()).toBe(path.basename(declared.source));
    }
    expect(
      JSON.parse(
        await readFile(path.join(libraryRoot, '7.8.9', 'installation.json'), 'utf8'),
      ),
    ).toEqual({ schema: 'release-owner-command-set/v1', version: '7.8.9' });

    const repeated = await installReleaseOwnerCommands({
      repositoryRoot,
      targetRoot,
      buildBinary,
    });
    expect(repeated.previousVersion).toBe('7.8.9');
    expect(repeated.reclaimedGenerations).toEqual([]);
    expect(builds).toBe(4);

    await unlink(path.join(libraryRoot, '7.8.9', 'stitchdevkit-release-log-read'));
    expect(
      installReleaseOwnerCommands({ repositoryRoot, targetRoot, buildBinary }),
    ).rejects.toThrow();
  });

  test('keeps the active owner command generation and only two rollbacks', async () => {
    const root = await tempRoot('devkit-owner-retention-');
    const repositoryRoot = path.join(root, 'repository');
    const targetRoot = path.join(root, 'host');
    await mkdir(path.join(repositoryRoot, 'scripts'), { recursive: true });
    await writeFile(
      path.join(repositoryRoot, 'package.json'),
      `${JSON.stringify({ version: '7.8.9' })}\n`,
    );
    const buildBinary = async (_source: string, destination: string) => {
      await writeFile(destination, '#!/usr/bin/env bun\n');
      await chmod(destination, 0o755);
    };
    await installReleaseOwnerCommands({ repositoryRoot, targetRoot, buildBinary });
    const libraryRoot = path.join(
      targetRoot,
      'usr/local/lib/stitchdevkit/release-observation',
    );
    for (const version of ['1.0.0', '1.0.1', '1.0.2', '1.0.3']) {
      await mkdir(path.join(libraryRoot, version));
      await writeFile(path.join(libraryRoot, version, 'owner-command'), version);
    }

    const receipt = await installReleaseOwnerCommands({
      repositoryRoot,
      targetRoot,
      buildBinary,
    });

    expect(receipt.reclaimedGenerations).toEqual([
      { version: '1.0.1', bytes: 5 },
      { version: '1.0.0', bytes: 5 },
    ]);
    expect(await readlink(path.join(libraryRoot, 'current'))).toBe(
      path.join(libraryRoot, '7.8.9'),
    );
    expect(
      await Bun.file(path.join(libraryRoot, '1.0.2', 'owner-command')).exists(),
    ).toBe(true);
    expect(
      await Bun.file(path.join(libraryRoot, '1.0.3', 'owner-command')).exists(),
    ).toBe(true);
  });
});

/**
 * The declaration this installer trusts, checked against the disk.
 *
 * `source` is a path, and a path outlives the file it names. When the node read
 * commands were withdrawn, three entries here went on pointing at deleted
 * `*-cli.ts` modules through a full release: the suite never noticed because it
 * installs with a stub `buildBinary` that touches no real file, and nothing
 * else compiles owner commands during a gate run. The failure would have
 * surfaced on the next owner install, as root, on the machine that publishes.
 *
 * This repository already refuses an exemption that names a file which does not
 * exist; the same rule simply had never been pointed here.
 */
describe('the owner commands this installer declares', () => {
  test('every declared source is a file that exists', async () => {
    const missing: string[] = [];
    for (const command of RELEASE_OWNER_COMMAND_SOURCES) {
      const absolute = path.resolve(import.meta.dir, '..', command.source);
      if (!(await Bun.file(absolute).exists())) missing.push(command.source);
    }
    expect(missing).toEqual([]);
  });

  /* The denominator, so a green here is not a green over an empty list. */
  test('the list names something, and each name once', () => {
    const names = RELEASE_OWNER_COMMAND_SOURCES.map((command) => command.name);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });
});
