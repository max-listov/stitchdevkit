import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readReleaseOrigin, withFileFence } from 'stitchdevkit';
import { readPublicationRuns } from '../packages/sdk/release/src/publication/runs-read.ts';
import { createTransactionContext } from '../scripts/release-transaction/context.ts';
import { runCanonicalRelease } from '../scripts/release-transaction/engine.ts';
import { promoteChannel } from '../scripts/release-transaction/origin-stages.ts';
import { transactionFixture } from './fixtures/release-transaction-host.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const roots = temporaryRoots();

describe('withFileFence propagates system errors and releases locks cleanly', () => {
  test('propagates ENOENT, EISDIR, ELOOP (and EACCES when unprivileged) instead of returning acquired: false', async () => {
    const root = await roots('devkit-file-fence-errors-');
    await expect(
      withFileFence({
        lockFile: path.join(root, 'missing-parent', 'transaction.lock'),
        action: async () => 'never',
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const dirPath = path.join(root, 'a-directory');
    await mkdir(dirPath);
    await expect(
      withFileFence({
        lockFile: dirPath,
        action: async () => 'never',
      }),
    ).rejects.toMatchObject({ code: 'EISDIR' });

    const target = path.join(root, 'real.lock');
    const link = path.join(root, 'sym.lock');
    await writeFile(target, '');
    await symlink(target, link);
    await expect(
      withFileFence({
        lockFile: link,
        action: async () => 'never',
      }),
    ).rejects.toMatchObject({ code: 'ELOOP' });

    if ((process.getuid?.() ?? 0) !== 0) {
      const readOnlyDir = path.join(root, 'ro-dir');
      await mkdir(readOnlyDir);
      await chmod(readOnlyDir, 0o500);
      try {
        await expect(
          withFileFence({
            lockFile: path.join(readOnlyDir, 'transaction.lock'),
            action: async () => 'never',
          }),
        ).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await chmod(readOnlyDir, 0o700);
      }
    }
  });

  test('releases the kernel lock when the action throws', async () => {
    const root = await roots('devkit-file-fence-throw-');
    const lockFile = path.join(root, 'transaction.lock');
    await expect(
      withFileFence({
        lockFile,
        action: async () => {
          throw new Error('boom-under-fence');
        },
      }),
    ).rejects.toThrow('boom-under-fence');
    expect(
      await withFileFence({
        lockFile,
        action: async () => 'reacquired',
      }),
    ).toEqual({ acquired: true, value: 'reacquired' });
  });

  test('one attempt by default; a fence that waits outlasts a holder that only asked, and not one that works', async () => {
    const root = await roots('devkit-file-fence-wait-');
    const lockFile = path.join(root, 'transaction.lock');
    const hold = () => {
      let release: (() => void) | undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: (() => void) | undefined;
      const holding = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const done = withFileFence({
        lockFile,
        action: async () => {
          entered?.();
          await released;
        },
      });
      return { holding, release: () => release?.(), done };
    };

    /* A holder that only asked: it lets go while the fence is still asking. */
    const asker = hold();
    await asker.holding;
    expect(await withFileFence({ lockFile, action: async () => 'never' })).toEqual({
      acquired: false,
    });
    const waiting = withFileFence({
      lockFile,
      waitMs: 30_000,
      action: async () => 'after the question',
    });
    asker.release();
    await asker.done;
    expect(await waiting).toEqual({ acquired: true, value: 'after the question' });

    /* A holder that works through the whole wait is another holder, as before. */
    const worker = hold();
    await worker.holding;
    expect(
      await withFileFence({ lockFile, waitMs: 60, action: async () => 'never' }),
    ).toEqual({ acquired: false });
    worker.release();
    await worker.done;
  });
});

describe('engine TOCTOU directory verification and abort handling before lock/fenced', () => {
  test('refuses to run when tx.root is replaced before lock verification', async () => {
    const fixture = await transactionFixture({
      publicationIdentity: true,
      declareContent: true,
    });
    const movedTo = `${fixture.transactionRoot}.moved`;

    await expect(
      runCanonicalRelease(fixture.profile, fixture.environment, {
        fence: async (input) => {
          await rename(fixture.transactionRoot, movedTo);
          await mkdir(fixture.transactionRoot, { recursive: true });
          return await withFileFence(input);
        },
      }),
    ).rejects.toThrow('release-transaction-root-moved');

    /* The replacement directory must not receive state.json or failure records from the moved attempt. */
    expect(
      await Bun.file(path.join(fixture.transactionRoot, 'state.json')).exists(),
    ).toBe(false);
    expect(await Bun.file(path.join(fixture.transactionRoot, 'failures')).exists()).toBe(
      false,
    );
  });

  test('an abort arriving before lock failure throws instead of recording a false fenced outcome', async () => {
    const fixture = await transactionFixture({
      publicationIdentity: true,
      declareContent: true,
    });
    const controller = new AbortController();
    const environment = { ...fixture.environment, signal: controller.signal };

    await expect(
      runCanonicalRelease(fixture.profile, environment, {
        fence: async () => {
          controller.abort(new Error('release-interrupted: SIGTERM'));
          return { acquired: false };
        },
      }),
    ).rejects.toThrow('release-interrupted: SIGTERM');

    const page = await readPublicationRuns({
      root: fixture.environment.publicationRoot,
    });
    expect(page.status).toBe('ok');
    if (page.status === 'ok') expect(page.runs).toEqual([]);
    expect(
      await Bun.file(path.join(fixture.transactionRoot, 'controller-outcomes')).exists(),
    ).toBe(false);
  });
});

describe('cancellation before irreversible origin stages stops without publishing or promoting', () => {
  test('abort right before stageReleaseOrigin stops at tagged with nothing staged, published, or promoted', async () => {
    const fixture = await transactionFixture({
      publicationIdentity: true,
      declareContent: true,
    });
    const controller = new AbortController();
    const baseHost = fixture.environment.host;
    const environment = {
      ...fixture.environment,
      signal: controller.signal,
      host: async (input: Parameters<typeof baseHost>[0]) => {
        const result = await baseHost(input);
        if (input.argv[0] === 'git' && input.argv[1] === 'archive') {
          controller.abort(new Error('release-interrupted: SIGTERM'));
        }
        return result;
      },
    };

    const outcome = await runCanonicalRelease(fixture.profile, environment);
    expect(outcome).toMatchObject({ status: 'failed', boundary: 'tagged' });
    if (outcome.status === 'failed') {
      expect(outcome.message).toContain('release-interrupted: SIGTERM');
    }

    const stagingEntries = await readdir(
      path.join(fixture.profile.originRoot, 'staging'),
    ).catch(() => {
      // tolerates: staging directory does not exist when nothing was staged.
      return [];
    });
    expect(stagingEntries).toEqual([]);
    const originRead = await readReleaseOrigin({
      originRoot: fixture.profile.originRoot,
      publicKeyPem: await Bun.file(fixture.profile.publicKeyPath).text(),
      version: fixture.profile.version,
    });
    expect(originRead.status).not.toBe('ok');
  });

  test('abort right after tag creation stops before origin staging, publishVersion, and promote', async () => {
    const fixture = await transactionFixture({
      publicationIdentity: true,
      declareContent: true,
    });
    const passed = await runCanonicalRelease(fixture.profile, fixture.environment, {
      stopAfterGates: true,
    });
    expect(passed.status).toBe('gates-passed');

    const controller = new AbortController();
    const baseHost = fixture.environment.host;
    const environment = {
      ...fixture.environment,
      signal: controller.signal,
      host: async (input: Parameters<typeof baseHost>[0]) => {
        const result = await baseHost(input);
        if (input.argv[0] === 'git' && input.argv[1] === 'mktag') {
          controller.abort(new Error('release-interrupted: SIGTERM'));
        }
        return result;
      },
    };
    const aborted = await runCanonicalRelease(fixture.profile, environment);
    expect(aborted).toMatchObject({ status: 'failed', boundary: 'tagged' });
    const originRead = await readReleaseOrigin({
      originRoot: fixture.profile.originRoot,
      publicKeyPem: await Bun.file(fixture.profile.publicKeyPath).text(),
      version: fixture.profile.version,
    });
    expect(originRead.status).not.toBe('ok');
  });

  test('abort arriving once the origin is staged stops before the version is published', async () => {
    const fixture = await transactionFixture({
      publicationIdentity: true,
      declareContent: true,
    });
    const controller = new AbortController();
    const stateFile = path.join(fixture.transactionRoot, 'state.json');
    const originIsStaged = () =>
      existsSync(stateFile) &&
      JSON.parse(readFileSync(stateFile, 'utf8')).state === 'origin-staged';
    /*
     * The interruption lands at the first moment the controller asks after the staging is recorded:
     * the question it asks before the one step that cannot be taken back.
     */
    const signal = new Proxy(controller.signal, {
      get(target, property) {
        if (property === 'throwIfAborted')
          return () => {
            if (originIsStaged())
              controller.abort(new Error('release-interrupted: SIGTERM'));
            target.throwIfAborted();
          };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const outcome = await runCanonicalRelease(fixture.profile, {
      ...fixture.environment,
      signal,
    });
    expect(outcome).toMatchObject({ status: 'failed', boundary: 'origin-staged' });
    if (outcome.status === 'failed')
      expect(outcome.message).toContain('release-interrupted: SIGTERM');
    /* Staged, and nothing further: the version is not in the origin and the channel has not moved. */
    expect(await readdir(path.join(fixture.profile.originRoot, 'staging'))).not.toEqual(
      [],
    );
    const originRead = await readReleaseOrigin({
      originRoot: fixture.profile.originRoot,
      publicKeyPem: await Bun.file(fixture.profile.publicKeyPath).text(),
      version: fixture.profile.version,
    });
    expect(originRead.status).not.toBe('ok');
  });

  test('promoteChannel refuses immediately when signal is already aborted', async () => {
    const fixture = await transactionFixture({
      publicationIdentity: true,
      declareContent: true,
    });
    const controller = new AbortController();
    controller.abort(new Error('release-interrupted: SIGTERM'));
    const tx = createTransactionContext(fixture.profile, {
      ...fixture.environment,
      signal: controller.signal,
    });
    const publicKeyPem = await Bun.file(fixture.profile.publicKeyPath).text();
    const privateKeyPem = await Bun.file(fixture.profile.privateKeyPath).text();
    const dummyManifest: Parameters<typeof promoteChannel>[1]['manifest'] = {
      schemaVersion: 1,
      version: fixture.profile.version,
      sourceSha: fixture.profile.candidateSha,
      suiteDigest: 'a'.repeat(64),
      releaseDigest: 'b'.repeat(64),
      publishedAt: fixture.profile.sealedAt,
      expiresAt: fixture.profile.expiresAt,
      retentionUntil: fixture.profile.retentionUntil,
      producer: {
        id: fixture.profile.producerId,
        algorithm: 'ed25519',
        keyId: 'd'.repeat(64),
      },
      suiteManifest: {
        name: 'suite.manifest.json',
        sha256: 'a'.repeat(64),
        bytes: 128,
      },
      suiteAssets: [
        { name: 'pkg.tgz', sha256: 'b'.repeat(64), bytes: 256 },
        { name: 'pkg.manifest.json', sha256: 'c'.repeat(64), bytes: 64 },
      ],
      sourceArchive: {
        name: 'source.tar.gz',
        sha256: 'd'.repeat(64),
        bytes: 512,
        format: 'git-archive-tar.gz',
      },
      signature: 'AAAA',
    };

    await expect(
      promoteChannel(tx, {
        publicKeyPem,
        privateKeyPem,
        manifest: dummyManifest,
        receiptDigest: 'e'.repeat(64),
      }),
    ).rejects.toThrow('release-interrupted: SIGTERM');
  });
});
