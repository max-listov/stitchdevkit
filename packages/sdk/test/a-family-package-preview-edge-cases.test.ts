import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { parseBunLockText } from '../src/bun-lockfile.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { previewVersionAgreesWithPin } from '../src/consumer-dependency-overrides.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import { restoreFilesOnFailure } from '../src/file-rollback.ts';
import { lstatOrNull } from '../src/fs-presence.ts';
import { inspectLegacyConsumerForms } from '../src/legacy-consumer-inspect.ts';
import { inspectPackagePreviews } from '../src/package-preview.ts';
import { previewPackage } from '../src/package-preview-add.ts';
import { retirePackagePreview } from '../src/package-preview-retire.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../src/package-supply-contract.ts';

const tempRoot = temporaryRoots();
const KIT = 'fixture-kit';
const SOURCE = { commit: 'd'.repeat(40), dirty: true };
const noInstall = async () => {};

const sriOf = (bytes: Uint8Array) =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

async function packPkg(
  work: string,
  input: {
    label: string;
    name: string;
    version: string;
    dependencies?: Record<string, string>;
    sdk?: boolean;
  },
): Promise<{ path: string; sha256: string; bytes: Uint8Array }> {
  const src = path.join(work, `src-${input.label}`);
  const out = path.join(work, `out-${input.label}`);
  await mkdir(src, { recursive: true });
  await mkdir(out, { recursive: true });
  const manifest: Record<string, unknown> = {
    name: input.name,
    version: input.version,
    type: 'module',
    exports: { '.': './index.js' },
    ...(input.dependencies ? { dependencies: input.dependencies } : {}),
    ...(input.sdk
      ? {
          devkitSupply: CURRENT_PACKAGE_SUPPLY,
          entrypoints: { update: './lib/entrypoints/update.js' },
        }
      : {}),
  };
  if (input.sdk) {
    await mkdir(path.join(src, 'lib'), { recursive: true });
    await writeFile(
      path.join(src, 'lib/package-imports.json'),
      JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} }),
    );
  }
  await writeFile(path.join(src, 'package.json'), JSON.stringify(manifest));
  await writeFile(
    path.join(src, 'index.js'),
    `export const tag = ${JSON.stringify(input.label)};\n`,
  );
  const packed = await runProcess(
    ['bun', 'pm', 'pack', '--destination', out, '--quiet'],
    src,
  );
  expect(packed.exitCode, packed.stderr).toBe(0);
  const [file] = (await readdir(out)).filter((entry) => entry.endsWith('.tgz'));
  const full = path.join(out, file ?? '');
  const bytes = new Uint8Array(await readFile(full));
  return { path: full, sha256: sha256Hex(bytes), bytes };
}

describe('unified preview edge cases, fail-closed guards, and consumer-update recovery', () => {
  test('backfills active fixture-kit preview into newly materialized scripts/release when stitchdevkit is added second', async () => {
    const work = await tempRoot('preview-reverse-order-');
    const kitReg = await packPkg(work, { label: 'kr', name: KIT, version: '0.1.0' });
    const dkReg = await packPkg(work, {
      label: 'dr',
      name: 'stitchdevkit',
      version: '0.319.0',
      dependencies: { [KIT]: '0.1.0' },
      sdk: true,
    });
    const registry = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const meta = (
          n: string,
          v: string,
          f: string,
          b: Uint8Array,
          d?: Record<string, string>,
        ) =>
          Response.json({
            name: n,
            'dist-tags': { latest: v },
            versions: {
              [v]: {
                name: n,
                version: v,
                type: 'module',
                exports: { '.': './index.js' },
                ...(d ? { dependencies: d } : {}),
                dist: {
                  tarball: `${url.origin}/${f}`,
                  integrity: sriOf(b),
                  shasum: createHash('sha1').update(b).digest('hex'),
                },
              },
            },
          });
        if (url.pathname === `/${KIT}`) return meta(KIT, '0.1.0', 'k.tgz', kitReg.bytes);
        if (url.pathname === '/stitchdevkit')
          return meta('stitchdevkit', '0.319.0', 'd.tgz', dkReg.bytes, {
            [KIT]: '0.1.0',
          });
        if (url.pathname === '/k.tgz')
          return new Response(new Blob([new Uint8Array(kitReg.bytes)]));
        if (url.pathname === '/d.tgz')
          return new Response(new Blob([new Uint8Array(dkReg.bytes)]));
        return new Response('404', { status: 404 });
      },
    });
    try {
      const root = path.join(work, 'consumer');
      await mkdir(path.join(root, 'packages/api'), { recursive: true });
      await mkdir(path.join(root, 'scripts/release'), { recursive: true });
      const bf = `[install]\nregistry = "http://127.0.0.1:${registry.port}/"\n[install.cache]\ndir = "${path.join(work, 'cache')}"\n`;
      await writeFile(path.join(root, 'bunfig.toml'), bf);
      await writeFile(path.join(root, 'scripts/release/bunfig.toml'), bf);
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({
          name: 'ws',
          private: true,
          workspaces: ['packages/*'],
          dependencies: { [KIT]: '0.1.0' },
        }),
      );
      await writeFile(
        path.join(root, 'packages/api/package.json'),
        JSON.stringify({
          name: '@ws/api',
          private: true,
          dependencies: { stitchdevkit: '0.319.0' },
        }),
      );
      /* scripts/release starts WITHOUT bun.lock and does NOT declare fixture-kit directly. */
      await writeFile(
        path.join(root, 'scripts/release/package.json'),
        JSON.stringify({
          name: 'ws-rel',
          private: true,
          dependencies: { stitchdevkit: '0.319.0' },
        }),
      );
      expect((await runProcess(['bun', 'install'], root)).exitCode).toBe(0);

      const kitV1 = await packPkg(work, { label: 'kv1', name: KIT, version: '0.1.0' });
      const dkV1 = await packPkg(work, {
        label: 'dv1',
        name: 'stitchdevkit',
        version: '0.319.0',
        dependencies: { [KIT]: '0.1.0' },
        sdk: true,
      });
      const addedKit = await previewPackage({
        consumerRoot: root,
        source: kitV1.path,
        treeSource: SOURCE,
        confirm: true,
      });
      const addedDk = await previewPackage({
        consumerRoot: root,
        source: dkV1.path,
        treeSource: SOURCE,
        confirm: true,
      });
      const relLock = parseBunLockText(
        await readFile(path.join(root, 'scripts/release/bun.lock'), 'utf8'),
      );
      expect(relLock.ok).toBe(true);
      if (relLock.ok) {
        expect(relLock.lock.packages[KIT]?.[0]).toBe(
          `${KIT}@../../${addedKit.receipt.archive}`,
        );
        expect(relLock.lock.packages.stitchdevkit?.[0]).toBe(
          `stitchdevkit@../../${addedDk.receipt.archive}`,
        );
      }
      await assertNoConsumerDevDeliveryForRelease(root);
    } finally {
      registry.stop(true);
    }
  }, 120_000);

  test('enforces slug collisions, duplicate sections, corrupt receipt retire, fileSpec parity, symlink rollback, and prerelease bounds', async () => {
    expect(previewVersionAgreesWithPin('0.146.0-dev.s0123456789ab', '0.146.0-rc.1')).toBe(
      false,
    );
    expect(previewVersionAgreesWithPin('not-a-ver', '^0.146.0')).toBe(false);

    const work = await tempRoot('preview-guards-');
    /* file-rollback: preserves 0-byte files and refuses symlinks. */
    const emptyFile = path.join(work, 'empty.txt');
    const linkFile = path.join(work, 'link.txt');
    await writeFile(emptyFile, '');
    await symlink(emptyFile, linkFile);
    await expect(
      restoreFilesOnFailure([emptyFile], async () => {
        await writeFile(emptyFile, 'dirty');
        throw new Error('fail');
      }),
    ).rejects.toThrow('fail');
    expect((await readFile(emptyFile)).byteLength).toBe(0);
    await expect(restoreFilesOnFailure([linkFile], async () => {})).rejects.toThrow(
      'file-rollback-unsafe-path',
    );

    const pkg = await packPkg(work, { label: 'foo', name: 'foo-bar', version: '1.0.0' });
    const root = path.join(work, 'repo');
    await mkdir(path.join(root, '.devkit/previews'), { recursive: true });
    await mkdir(path.join(root, 'packages/app'), { recursive: true });

    /* Slug collision (@foo/bar vs foo-bar). */
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { 'foo-bar': '1.0.0' },
      }),
    );
    await writeFile(
      path.join(root, 'packages/app/package.json'),
      JSON.stringify({ name: '@r/app', private: true }),
    );
    await writeFile(
      path.join(root, '.devkit/previews/foo-bar.json'),
      JSON.stringify({
        schema: 'package-preview/v1',
        name: '@foo/bar',
        version: '1.0.0',
        archive: `vendor/foo-bar/foo-bar-preview-${pkg.sha256.slice(0, 12)}.tgz`,
        sha256: pkg.sha256,
        npmVersion: '1.0.0',
        source: { kind: 'archive' },
        installedAt: '2026-12-18T00:00:00.000Z',
      }),
    );
    await expect(
      previewPackage({
        consumerRoot: root,
        source: pkg.path,
        confirm: true,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-slug-collision');
    await rm(path.join(root, '.devkit/previews/foo-bar.json'));

    /* Duplicate dependency sections for non-DevKit package are refused. */
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        private: true,
        dependencies: { 'foo-bar': '1.0.0' },
        devDependencies: { 'foo-bar': '1.0.0' },
      }),
    );
    await expect(
      previewPackage({
        consumerRoot: root,
        source: pkg.path,
        confirm: true,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-manifest-invalid');

    /* Corrupt receipt: retire requires --version, symlink receipt refuses unsafe-path. */
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', private: true, dependencies: { 'foo-bar': '1.0.0' } }),
    );
    const added = await previewPackage({
      consumerRoot: root,
      source: pkg.path,
      confirm: true,
      install: noInstall,
    });
    const receiptPath = path.join(root, '.devkit/previews/foo-bar.json');
    await writeFile(receiptPath, '{ broken');
    await expect(
      retirePackagePreview({
        consumerRoot: root,
        name: 'foo-bar',
        confirm: true,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-receipt-invalid');
    const retired = await retirePackagePreview({
      consumerRoot: root,
      name: 'foo-bar',
      version: '1.0.0',
      confirm: true,
      install: noInstall,
    });
    expect(retired.status).toBe('retired');
    expect(await lstatOrNull(receiptPath)).toBeNull();
    expect(await lstatOrNull(path.join(root, added.receipt.archive))).toBeNull();
    expect(
      JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).dependencies[
        'foo-bar'
      ],
    ).toBe('1.0.0');

    await symlink(emptyFile, receiptPath);
    await expect(
      retirePackagePreview({
        consumerRoot: root,
        name: 'foo-bar',
        version: '1.0.0',
        confirm: true,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-unsafe-path');
    await rm(receiptPath);

    /* Non-canonical file:vendor/stitchdevkit/... (missing ./) fails inspectPackagePreviews. */
    const dk = await packPkg(work, {
      label: 'dk',
      name: 'stitchdevkit',
      version: '0.319.0',
      sdk: true,
    });
    await expect(
      previewPackage({
        consumerRoot: root,
        source: dk.path,
        confirm: true,
        install: noInstall,
      }),
    ).rejects.toThrow('package-preview-undeclared');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        private: true,
        devDependencies: { stitchdevkit: '0.319.0' },
      }),
    );
    const dkRes = await previewPackage({
      consumerRoot: root,
      source: dk.path,
      confirm: true,
      install: noInstall,
    });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        private: true,
        devDependencies: { stitchdevkit: `file:${dkRes.receipt.archive}` },
      }),
    );
    const states = await inspectPackagePreviews(root);
    expect(states[0]?.status).toBe('invalid');

    /* Nested override selector & null catalog emit manual removal hints, not broken retire commands. */
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        private: true,
        workspaces: ['packages/*'],
        catalogs: { 'devkit-trial': null },
        overrides: { 'parent > child': 'file:./.devkit/trials/child.tgz' },
      }),
    );
    const findings = await inspectLegacyConsumerForms(root);
    expect(
      findings.some(
        (f) =>
          f.packageName === null &&
          f.migrationCommand.startsWith('remove catalogs.devkit-trial'),
      ),
    ).toBe(true);
    expect(
      findings.some(
        (f) =>
          f.packageName === null &&
          f.migrationCommand.startsWith('remove overrides.parent > child'),
      ),
    ).toBe(true);

    /* File-instead-of-directory .devkit/previews reports invalid without throwing. */
    await rm(path.join(root, '.devkit/previews'), { recursive: true, force: true });
    await writeFile(path.join(root, '.devkit/previews'), 'not-a-dir');
    const dirStates = await inspectPackagePreviews(root);
    expect(dirStates[0]?.status).toBe('invalid');

    /* Corrupt sibling manifest fails closed in assertNoConsumerDevDeliveryForRelease. */
    await rm(path.join(root, '.devkit'), { recursive: true, force: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'r', private: true, workspaces: ['packages/*'] }),
    );
    await writeFile(path.join(root, 'packages/app/package.json'), '{ invalid');
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      'release-dev-delivery-refused',
    );
  });
});
