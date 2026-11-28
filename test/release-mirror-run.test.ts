import { describe, expect, test } from 'bun:test';
import { copyFile, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyDevKitSuite } from 'stitchdevkit';
import {
  type MirrorCommand,
  type MirrorDependencies,
  runOwnerMirror,
} from '../scripts/release-mirror-run.ts';
import { prepareMirrorSuite } from '../scripts/release-mirror-source.ts';
import { runCanonicalRelease } from '../scripts/release-transaction/engine.ts';
import { verifyTerminalReceipt } from '../scripts/release-transaction/receipt-verification.ts';
import {
  type TransactionFixture,
  transactionFixture,
} from './fixtures/release-transaction-host.ts';
import { requireProcess } from './fixtures/run-process.ts';

/** A verified release in a temporary machine, and the mirror's view of it: a forge that records what it is asked. */
async function mirrorFixture(overrides: { remoteTag?: (local: string) => string } = {}) {
  const fixture = await transactionFixture({ mirror: true });
  const released = await runCanonicalRelease(fixture.profile, fixture.environment);
  if (released.status !== 'release-verified') throw new Error(JSON.stringify(released));
  const forge: string[][] = [];
  const uploaded = new Map<string, string>();
  const uploadedBytes = new Map<string, number>();
  const prepared: Parameters<typeof prepareMirrorSuite>[0][] = [];
  const run: MirrorCommand = async (argv) => {
    forge.push([...argv]);
    const [executable, ...args] = argv;
    if (executable === 'git' && args[0] === 'rev-parse') {
      return await requireProcess(['git', ...args], fixture.repository);
    }
    if (executable === 'git' && args[0] === 'ls-remote') {
      const local = await requireProcess(
        ['git', 'rev-parse', `refs/tags/v${fixture.profile.version}`],
        fixture.repository,
      );
      return `${overrides.remoteTag?.(local) ?? local}\trefs/tags/v${fixture.profile.version}`;
    }
    if (executable === 'gh' && args[0] === 'release' && args[1] === 'view') {
      throw new Error('release not found');
    }
    if (executable === 'gh' && args[1] === 'create') {
      for (const asset of args.filter(
        (value) => value.endsWith('.json') || value.endsWith('.tgz'),
      )) {
        uploaded.set(path.basename(asset), asset);
        uploadedBytes.set(path.basename(asset), (await stat(asset)).size);
      }
    }
    if (executable === 'prlimit') {
      const pattern = args[args.indexOf('--pattern') + 1] ?? '';
      const directory = args[args.indexOf('--dir') + 1] ?? '';
      await copyFile(uploaded.get(pattern) ?? '', path.join(directory, pattern));
    }
    return '';
  };
  const dependencies: MirrorDependencies = {
    run,
    ownerUid: fixture.environment.ownerUid,
    verifyReceipt: (input) =>
      verifyTerminalReceipt({ ...input, host: fixture.environment.host }),
    prepareSuite: async (input) => {
      prepared.push(input);
      return await prepareMirrorSuite(input);
    },
    verifyDownloadedSuite: (manifestPath) =>
      verifyDevKitSuite(manifestPath, { anchoredDirectory: true }),
    now: () => new Date(),
  };
  return { fixture, released, forge, uploadedBytes, prepared, dependencies };
}

const mirrorStatePath = (fixture: TransactionFixture) =>
  path.join(fixture.transactionRoot, 'mirror.json');

describe('the owner mirror', () => {
  test('pushes the tag, uploads exactly the three signed files and compares what it downloads', async () => {
    const { fixture, released, forge, uploadedBytes, prepared, dependencies } =
      await mirrorFixture();
    const outcome = await runOwnerMirror(fixture.profile, dependencies);
    expect(outcome).toEqual({ status: 'mirrored', version: '1.2.3' });
    const verbs = forge.map((argv) => argv.slice(0, 3).join(' '));
    expect(verbs.indexOf('git push origin')).toBeGreaterThan(-1);
    expect(verbs.indexOf('git push origin')).toBeLessThan(
      verbs.indexOf('gh release create'),
    );
    const create = forge.find((argv) => argv[1] === 'release' && argv[2] === 'create');
    expect(
      create?.filter((value) => value.endsWith('.json') || value.endsWith('.tgz')),
    ).toHaveLength(3);
    /* Every upload is read back, each under a size cap equal to the file that was uploaded. */
    const downloads = forge.filter((argv) => argv[0] === 'prlimit');
    expect(downloads).toHaveLength(3);
    for (const download of downloads) {
      const asset = download[download.indexOf('--pattern') + 1] ?? '';
      expect(download[1]).toBe(`--fsize=${uploadedBytes.get(asset)}`);
    }
    /* The suite comes from the signed origin by the receipt's own identity, not from transaction scratch. */
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toMatchObject({
      originRoot: fixture.profile.originRoot,
      version: released.receipt.version,
      suiteDigest: released.receipt.suiteDigest,
      releaseDigest: released.receipt.releaseDigest,
    });
    expect(
      prepared[0]?.destination.startsWith(
        path.join(fixture.transactionRoot, 'mirror-staging'),
      ),
    ).toBeTrue();
    const state = JSON.parse(await readFile(mirrorStatePath(fixture), 'utf8'));
    expect(state).toMatchObject({
      status: 'mirrored',
      receiptDigest: released.receipt.receiptDigest,
    });
    /* Both scratch roots of the attempt are gone. */
    expect(await readdir(path.join(fixture.transactionRoot, 'mirror-staging'))).toEqual(
      [],
    );
    expect(await readdir(path.join(fixture.transactionRoot, 'mirror-downloads'))).toEqual(
      [],
    );
  });

  test('bytes that came back from the forge differently are a pending attempt, not a mirrored one', async () => {
    const { fixture, forge, dependencies } = await mirrorFixture();
    const tampering: MirrorDependencies = {
      ...dependencies,
      run: async (argv) => {
        const out = await dependencies.run(argv);
        if (argv[0] === 'prlimit' && argv.some((value) => value.endsWith('.tgz'))) {
          const directory = argv[argv.indexOf('--dir') + 1] ?? '';
          const pattern = argv[argv.indexOf('--pattern') + 1] ?? '';
          await writeFile(path.join(directory, pattern), 'not what was uploaded');
        }
        return out;
      },
    };
    const outcome = await runOwnerMirror(fixture.profile, tampering);
    expect(outcome.status).toBe('mirror-pending');
    expect(forge.some((argv) => argv[0] === 'prlimit')).toBeTrue();
    const state = JSON.parse(await readFile(mirrorStatePath(fixture), 'utf8'));
    expect(state.status).toBe('mirror-pending');
    expect(state.nextRetryAt).not.toBeNull();
  });

  test('a remote tag that names other bytes stops the mirror before anything is uploaded', async () => {
    const { fixture, forge, dependencies } = await mirrorFixture({
      remoteTag: () => 'f'.repeat(40),
    });
    const outcome = await runOwnerMirror(fixture.profile, dependencies);
    expect(outcome).toMatchObject({
      status: 'mirror-pending',
      message: expect.stringContaining('conflicts with canonical tag'),
    });
    expect(forge.some((argv) => argv[1] === 'release')).toBeFalse();
  });

  test('a receipt the machine can no longer verify stops it before the tag is pushed', async () => {
    const { fixture, forge, dependencies } = await mirrorFixture();
    await requireProcess(['git', 'tag', '-d', 'v1.2.3'], fixture.repository);
    const outcome = await runOwnerMirror(fixture.profile, dependencies);
    expect(outcome).toMatchObject({
      status: 'mirror-pending',
      message: expect.stringContaining('not independently verifiable'),
    });
    expect(forge.some((argv) => argv[1] === 'push')).toBeFalse();
  });

  test('an owner that does not mirror is told so, and a pending attempt is deferred until its retry time', async () => {
    const fixture = await transactionFixture();
    const unused: MirrorDependencies = {
      run: async () => {
        throw new Error('a disabled mirror runs nothing');
      },
      ownerUid: fixture.environment.ownerUid,
      verifyReceipt: async () => ({ verified: true }),
      prepareSuite: async () => {
        throw new Error('a disabled mirror reads nothing');
      },
      verifyDownloadedSuite: async () => {
        throw new Error('a disabled mirror downloads nothing');
      },
      now: () => new Date(),
    };
    expect(await runOwnerMirror(fixture.profile, unused)).toEqual({
      status: 'mirror-disabled',
      version: '1.2.3',
    });

    const { fixture: mirrored, dependencies } = await mirrorFixture({
      remoteTag: () => 'f'.repeat(40),
    });
    const first = await runOwnerMirror(mirrored.profile, dependencies);
    expect(first.status).toBe('mirror-pending');
    const second = await runOwnerMirror(mirrored.profile, dependencies);
    expect(second).toMatchObject({ status: 'mirror-deferred', version: '1.2.3' });
  });
});
