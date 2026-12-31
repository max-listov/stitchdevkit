import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { DevkitCliOutputSchemas } from '../release/src/cli/schemas.ts';
import { parseBunLockText } from '../src/bun-lockfile.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import {
  isPreviewPin,
  type PreviewPin,
  previewVersionAgreesWithPin,
} from '../src/consumer-dependency-overrides.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import { verifyInstalledConsumerRelease } from '../src/consumer-verify.ts';
import { doctorConsumer } from '../src/doctor.ts';
import {
  installedDependencyMatchesPin,
  installedPeerMatchesRange,
} from '../src/installed-sdk-provider.ts';
import { inspectPackagePreviews, packagePreviewPins } from '../src/package-preview.ts';
import { previewPackage } from '../src/package-preview-add.ts';
import { runPackagePreviewCli } from '../src/package-preview-cli.ts';
import { retirePackagePreview } from '../src/package-preview-retire.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../src/package-supply-contract.ts';
import { programStitchkitRefusal } from '../src/program-stitchkit.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
const KIT = 'fixture-kit';
const SOURCE = { commit: 'a'.repeat(40), dirty: true };

let work = '';
let registry: ReturnType<typeof Bun.serve> | undefined;
const registryFiles = new Map<string, Uint8Array<ArrayBufferLike>>();

const sriOf = (bytes: Uint8Array) =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

async function packFakePackage(input: {
  label: string;
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  body?: string;
  sdk?: boolean;
}): Promise<{ tarballPath: string; sha256: string; bytes: Uint8Array }> {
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
  };
  if (input.sdk) {
    manifest.devkitSupply = CURRENT_PACKAGE_SUPPLY;
    manifest.entrypoints = { update: './lib/entrypoints/update.js' };
    await mkdir(path.join(src, 'lib'), { recursive: true });
    await writeFile(
      path.join(src, 'lib/package-imports.json'),
      JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} }),
    );
  }
  await writeFile(
    path.join(src, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeFile(
    path.join(src, 'index.js'),
    input.body ?? `export const tag = ${JSON.stringify(input.label)};\n`,
  );
  const packed = await runProcess(
    ['bun', 'pm', 'pack', '--destination', out, '--quiet'],
    src,
  );
  expect(packed.exitCode, packed.stderr).toBe(0);
  const [file] = (await readdir(out)).filter((entry) => entry.endsWith('.tgz'));
  const tarballPath = path.join(out, file ?? '');
  const bytes = new Uint8Array(await readFile(tarballPath));
  return { tarballPath, sha256: sha256Hex(bytes), bytes };
}

beforeAll(async () => {
  work = await tempRoot('one-form-preview-');
  const kitReg = await packFakePackage({ label: 'kit-reg', name: KIT, version: '0.1.0' });
  const dkReg = await packFakePackage({
    label: 'dk-reg',
    name: 'stitchdevkit',
    version: '0.319.0',
    dependencies: { [KIT]: '0.1.0' },
    sdk: true,
  });
  registryFiles.set(`/${KIT}-0.1.0.tgz`, kitReg.bytes);
  registryFiles.set('/stitchdevkit-0.319.0.tgz', dkReg.bytes);
  const meta = (
    origin: string,
    name: string,
    version: string,
    file: string,
    bytes: Uint8Array,
    deps?: Record<string, string>,
  ) => ({
    name,
    'dist-tags': { latest: version },
    versions: {
      [version]: {
        name,
        version,
        type: 'module',
        exports: { '.': './index.js' },
        ...(deps ? { dependencies: deps } : {}),
        ...(name === 'stitchdevkit'
          ? {
              devkitSupply: CURRENT_PACKAGE_SUPPLY,
              entrypoints: { update: './lib/entrypoints/update.js' },
            }
          : {}),
        dist: {
          tarball: `${origin}/${file}`,
          integrity: sriOf(bytes),
          shasum: createHash('sha1').update(bytes).digest('hex'),
        },
      },
    },
  });
  registry = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === `/${KIT}`)
        return Response.json(
          meta(url.origin, KIT, '0.1.0', `${KIT}-0.1.0.tgz`, kitReg.bytes),
        );
      if (url.pathname === '/stitchdevkit')
        return Response.json(
          meta(
            url.origin,
            'stitchdevkit',
            '0.319.0',
            'stitchdevkit-0.319.0.tgz',
            dkReg.bytes,
            { [KIT]: '0.1.0' },
          ),
        );
      const blob = registryFiles.get(url.pathname);
      if (blob) return new Response(new Blob([new Uint8Array(blob)]));
      return new Response('not found', { status: 404 });
    },
  });
});

afterAll(() => registry?.stop(true));

async function createWorkspaceConsumer(): Promise<string> {
  const root = await tempRoot('one-form-consumer-');
  const api = path.join(root, 'packages/api');
  const release = path.join(root, 'scripts/release');
  for (const dir of [api, release, path.join(root, '.devkit')]) {
    await mkdir(dir, { recursive: true });
  }
  const bunfig = `[install]\nregistry = "http://127.0.0.1:${registry?.port}/"\n\n[install.cache]\ndir = "${path.join(work, 'bun-cache')}"\n`;
  await writeFile(path.join(root, 'bunfig.toml'), bunfig);
  await writeFile(path.join(release, 'bunfig.toml'), bunfig);
  /* Root intentionally does NOT declare stitchdevkit; only packages/api and scripts/release do. */
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'sample-ws',
        private: true,
        workspaces: ['packages/*'],
        dependencies: { [KIT]: '0.1.0' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(api, 'package.json'),
    `${JSON.stringify(
      {
        name: '@sample/api',
        private: true,
        dependencies: { [KIT]: '^0.1.0', stitchdevkit: '0.319.0' },
      },
      null,
      2,
    )}\n`,
  );
  /* scripts/release starts WITHOUT a bun.lock to verify membership-based install root discovery. */
  await writeFile(
    path.join(release, 'package.json'),
    `${JSON.stringify(
      {
        name: 'sample-release',
        private: true,
        dependencies: { stitchdevkit: '0.319.0' },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n.devkit/gates.json\n');
  const installed = await runProcess(['bun', 'install'], root);
  expect(installed.exitCode, installed.stderr).toBe(0);
  return root;
}

describe('one unified vendor/ preview form for every family package including DevKit', () => {
  test('installs both fixture-kit and stitchdevkit with one locked copy each, no dotdot, verifies under isolated linker, and retires cleanly', async () => {
    const root = await createWorkspaceConsumer();
    const packDk = (label: string) =>
      packFakePackage({
        label,
        name: 'stitchdevkit',
        version: '0.319.0',
        dependencies: { [KIT]: '0.1.0' },
        sdk: true,
      });
    const kitV1 = await packFakePackage({ label: 'kit-v1', name: KIT, version: '0.1.0' });
    const [dkV1, dkV2] = await Promise.all([packDk('dk-v1'), packDk('dk-v2')]);
    const dk = (source: { tarballPath: string; sha256: string }) =>
      previewPackage({
        consumerRoot: root,
        source: source.tarballPath,
        sha256: source.sha256,
        treeSource: SOURCE,
        confirm: true,
      });

    /* Install stitchdevkit first while scripts/release still has no bun.lock, then fixture-kit so
     * fixture-kit also pins the transitive copy introduced inside scripts/release. */
    const addedDk = await dk(dkV1);
    expect(addedDk.receipt.npmVersion).toBe('0.319.0');
    expect(
      await Bun.file(path.join(root, '.devkit/previews/stitchdevkit.json')).exists(),
    ).toBe(true);
    expect(await Bun.file(path.join(root, '.devkit/devkit-preview.json')).exists()).toBe(
      false,
    );
    /* scripts/release was picked up despite lacking a prior bun.lock. */
    expect(await Bun.file(path.join(root, 'scripts/release/bun.lock')).exists()).toBe(
      true,
    );
    expect(
      JSON.parse(await readFile(path.join(root, 'scripts/release/package.json'), 'utf8'))
        .overrides,
    ).toMatchObject({
      stitchdevkit: expect.stringContaining('../../vendor/stitchdevkit/'),
    });

    const addedKit = await previewPackage({
      consumerRoot: root,
      source: kitV1.tarballPath,
      sha256: kitV1.sha256,
      treeSource: SOURCE,
      confirm: true,
    });
    expect(addedKit.receipt.archive).toBe(
      `vendor/${KIT}/${KIT}-preview-${kitV1.sha256.slice(0, 12)}.tgz`,
    );
    expect(
      JSON.parse(await readFile(path.join(root, 'scripts/release/package.json'), 'utf8'))
        .overrides,
    ).toMatchObject({ [KIT]: expect.stringContaining(`../../vendor/${KIT}/`) });

    /* One locked copy per package in both lockfiles; root, workspace member and stitchdevkit resolve the same path without `..`. */
    const lockKeys = async (dir: string, pkg: string) => {
      const parsed = parseBunLockText(await readFile(path.join(dir, 'bun.lock'), 'utf8'));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return [];
      return Object.entries(parsed.lock.packages)
        .filter(([k]) => k === pkg || k.endsWith(`/${pkg}`))
        .map(([, v]) => v[0]);
    };
    expect(await lockKeys(root, KIT)).toEqual([`${KIT}@./${addedKit.receipt.archive}`]);
    expect(await lockKeys(root, 'stitchdevkit')).toEqual([
      `stitchdevkit@./${addedDk.receipt.archive}`,
    ]);
    expect(await lockKeys(path.join(root, 'scripts/release'), KIT)).toEqual([
      `${KIT}@../../${addedKit.receipt.archive}`,
    ]);
    expect(await lockKeys(path.join(root, 'scripts/release'), 'stitchdevkit')).toEqual([
      `stitchdevkit@../../${addedDk.receipt.archive}`,
    ]);
    const rootKitReal = await realpath(path.join(root, 'node_modules', KIT));
    const dkReal = await realpath(
      path.join(root, 'packages/api/node_modules/stitchdevkit'),
    );
    expect(await realpath(path.join(root, 'packages/api/node_modules', KIT))).toBe(
      rootKitReal,
    );
    expect(await realpath(Bun.resolveSync(KIT, dkReal))).toBe(
      path.join(rootKitReal, 'index.js'),
    );
    expect(rootKitReal).not.toContain('..');
    expect(dkReal).not.toContain('..');

    /* Verify succeeds even though root package.json does not declare stitchdevkit (isolated linker). */
    const verified = await verifyInstalledConsumerRelease(root);
    expect(verified.source).toBe('npm');
    if (verified.source === 'npm') {
      expect(verified.devDelivery).toMatchObject({
        kind: 'preview',
        buildHash: dkV1.sha256,
        backedUpVersion: '0.319.0',
      });
    }
    const doctor = await doctorConsumer({ root });
    expect(doctor.checks.filter((c) => c.id === 'devkit-preview-active').length).toBe(1);
    expect(
      doctor.checks.filter((c) => c.id === 'package-preview-active').map((c) => c.detail),
    ).toEqual([expect.stringContaining(KIT)]);
    await assertNoConsumerDevDeliveryForRelease(root);

    /* devkit preview --json returns devkit-preview/v3 with no trials field. */
    const lines: string[] = [];
    expect(
      await runPackagePreviewCli([root, '--json'], { stdout: (l) => lines.push(l) }),
    ).toBe(0);
    const parsedJson = DevkitCliOutputSchemas.preview.parse(JSON.parse(lines.join('')));
    expect(parsedJson.schema).toBe('devkit-preview/v3');
    expect('trials' in parsedJson).toBe(false);
    expect(parsedJson.previews.length).toBe(2);
    expect(
      DevkitCliOutputSchemas.preview.safeParse({
        schema: 'devkit-preview/v2',
        trials: [],
        previews: [],
      }).success,
    ).toBe(false);

    /* Repeat preview with same version 0.319.0 replaces archive & installed bytes without rm(node_modules). */
    const addedDk2 = await previewPackage({
      consumerRoot: root,
      source: dkV2.tarballPath,
      sha256: dkV2.sha256,
      treeSource: SOURCE,
      confirm: true,
    });
    expect(await Bun.file(path.join(root, addedDk.receipt.archive)).exists()).toBe(false);
    expect(
      await readFile(
        path.join(root, 'packages/api/node_modules/stitchdevkit/index.js'),
        'utf8',
      ),
    ).toContain('dk-v2');

    /* Tampered DevKit archive fails with release-devkit-preview-invalid; mismatched filename cannot shadow. */
    const dkArchiveAbs = path.join(root, addedDk2.receipt.archive);
    const dkOrigBytes = await readFile(dkArchiveAbs);
    await writeFile(dkArchiveAbs, 'corrupted-devkit');
    await writeFile(
      path.join(root, '.devkit/previews/z-shadow.json'),
      JSON.stringify({ ...addedDk2.receipt, sha256: sha256Hex('corrupted-devkit') }),
    );
    const pins = await packagePreviewPins(root);
    expect(pins.get('stitchdevkit')?.status).toBe('invalid');
    expect(pins.get('z-shadow')?.status).toBe('invalid');
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      'release-devkit-preview-invalid',
    );
    await writeFile(dkArchiveAbs, dkOrigBytes);
    const dkReceiptPath = path.join(root, '.devkit/previews/stitchdevkit.json');
    const savedDkReceipt = await readFile(dkReceiptPath, 'utf8');
    await writeFile(dkReceiptPath, '{ corrupt');
    /* Corrupt receipt does not block repair via repeat preview add, and does not fabricate pins. */
    await previewPackage({
      consumerRoot: root,
      source: dkV2.tarballPath,
      sha256: dkV2.sha256,
      treeSource: SOURCE,
      confirm: true,
    });
    await expect(
      retirePackagePreview({ consumerRoot: root, name: 'stitchdevkit', confirm: true }),
    ).rejects.toThrow('package-preview-retire-version-required');
    await writeFile(dkReceiptPath, savedDkReceipt);
    await Bun.file(path.join(root, '.devkit/previews/z-shadow.json')).unlink();

    /* Tampered non-DevKit archive fails with release-package-preview-invalid. */
    const kitArchiveAbs = path.join(root, addedKit.receipt.archive);
    const kitOrigBytes = await readFile(kitArchiveAbs);
    await writeFile(kitArchiveAbs, 'corrupted-kit');
    await expect(assertNoConsumerDevDeliveryForRelease(root)).rejects.toThrow(
      'release-package-preview-invalid',
    );
    await writeFile(kitArchiveAbs, kitOrigBytes);

    /* Path traversal receipt is refused in retire without deleting anything. */
    const receiptPath = path.join(root, `.devkit/previews/${KIT}.json`);
    const savedReceipt = await readFile(receiptPath, 'utf8');
    const sentinel = path.join(root, 'keep.txt');
    await writeFile(sentinel, 'do-not-delete');
    await writeFile(
      receiptPath,
      JSON.stringify({ ...JSON.parse(savedReceipt), archive: 'keep.txt' }),
    );
    await expect(
      retirePackagePreview({ consumerRoot: root, name: KIT, confirm: true }),
    ).rejects.toThrow('package-preview-receipt-invalid');
    expect(await Bun.file(sentinel).exists()).toBe(true);
    await writeFile(receiptPath, savedReceipt);

    /* Retire without --version refuses if declaredSpecs misses a pointing manifest. */
    const incomplete = JSON.parse(savedReceipt);
    delete incomplete.declaredSpecs['packages/api/package.json'];
    await writeFile(receiptPath, JSON.stringify(incomplete));
    await expect(
      retirePackagePreview({ consumerRoot: root, name: KIT, confirm: true }),
    ).rejects.toThrow('package-preview-retire-version-required');
    await writeFile(receiptPath, savedReceipt);

    /* Retire both and verify --frozen-lockfile succeeds. */
    await retirePackagePreview({
      consumerRoot: root,
      name: 'stitchdevkit',
      confirm: true,
    });
    await retirePackagePreview({ consumerRoot: root, name: KIT, confirm: true });
    expect(await inspectPackagePreviews(root)).toEqual([]);
    expect(
      JSON.parse(await readFile(path.join(root, 'packages/api/package.json'), 'utf8'))
        .dependencies,
    ).toEqual({ [KIT]: '^0.1.0', stitchdevkit: '0.319.0' });
    expect(
      (await runProcess(['bun', 'install', '--frozen-lockfile'], root)).exitCode,
    ).toBe(0);
    expect(
      (
        await runProcess(
          ['bun', 'install', '--frozen-lockfile'],
          path.join(root, 'scripts/release'),
        )
      ).exitCode,
    ).toBe(0);
  }, 180_000);

  test('admits publishDevSdk prereleases (X.Y.Z-dev.s<12hex>) matching or above pin base version, and refuses older or invalid previews', async () => {
    const devSame = '0.154.0-dev.s0123456789ab';
    const devNewer = '0.155.0-dev.s0123456789ab';
    const devOlder = '0.152.9-dev.s0123456789ab';
    expect(previewVersionAgreesWithPin(devSame, '0.154.0')).toBe(true);
    expect(previewVersionAgreesWithPin(devSame, '>=0.154.0 <1')).toBe(true);
    expect(previewVersionAgreesWithPin(devNewer, '0.154.0')).toBe(true);
    expect(previewVersionAgreesWithPin(devOlder, '0.154.0')).toBe(false);

    const fakeRoot = await tempRoot('pin-check-');
    const archive = path.join(
      fakeRoot,
      'vendor/stitchkit/stitchkit-preview-0123456789ab.tgz',
    );
    const intact = new Map<string, PreviewPin>([
      ['stitchkit', { status: 'intact', archive, version: devSame }],
    ]);
    const invalid = new Map<string, PreviewPin>([
      ['stitchkit', { status: 'invalid', reason: 'tampered' }],
    ]);
    expect(
      isPreviewPin({
        manifestFile: path.join(fakeRoot, 'package.json'),
        name: 'stitchkit',
        spec: 'file:./vendor/stitchkit/stitchkit-preview-0123456789ab.tgz',
        pin: '0.154.0',
        previews: intact,
      }),
    ).toBe(true);
    expect(installedDependencyMatchesPin('stitchkit', devSame, '0.154.0', intact)).toBe(
      true,
    );
    expect(installedDependencyMatchesPin('stitchkit', devSame, '0.154.0', invalid)).toBe(
      false,
    );
    expect(installedPeerMatchesRange('stitchkit', devSame, '>=0.154.0 <1', intact)).toBe(
      true,
    );

    const makeEntry = async (version: string) => {
      const dir = await tempRoot('prog-sk-');
      await mkdir(path.join(dir, 'node_modules/stitchkit'), { recursive: true });
      await writeFile(
        path.join(dir, 'node_modules/stitchkit/package.json'),
        JSON.stringify({ name: 'stitchkit', version }),
      );
      const entry = path.join(dir, 'entry.ts');
      await writeFile(entry, 'export {};\n');
      return entry;
    };
    expect(await programStitchkitRefusal(await makeEntry(devNewer))).toBeNull();
    expect(await programStitchkitRefusal(await makeEntry(devOlder))).toContain(
      'runtime-program-stitchkit-unsupported',
    );
  });
});
