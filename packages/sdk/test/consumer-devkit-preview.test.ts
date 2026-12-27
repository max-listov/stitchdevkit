import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { buildNpmUpdatePlan } from '../release/src/consumer-update/npm-update-plan.ts';
import { openConsumerUpdateRun } from '../release/src/consumer-update/run-state.ts';
import type { GithubReleasesNodeUpdateSource } from '../release/src/node/update/source-github-releases.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../src/consumer-dev-delivery.ts';
import { verifyInstalledConsumerRelease } from '../src/consumer-verify.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { writeInstalledSdkBoundary } from './fixtures/installed-sdk-boundary.ts';

/*
 * A DevKit preview is how a private consumer releases with a DevKit version that is not published
 * yet: the archive of the working tree is committed with the consumer, and the consumer returns to
 * npm with `devkit consumer-update` once the version is out. Unlike the temporary dev delivery, the
 * release paths admit it, and only when its receipt, archive, pin and installation agree.
 */

const tempRoot = temporaryRoots();
const VALID_NPM_INTEGRITY =
  'sha512-IYmmqSV13A2xotmJHbOkwh8/sIzK/ZzVsDxoSJL7lSr8I4JMCMLopR4rCJJzVKo8IyK8OU1lXUiQjBT35DiijQ==';
const ARCHIVE = new Uint8Array(Buffer.from('synthetic-stitchdevkit-preview-archive-v1'));
const BUILD_HASH = createHash('sha256').update(ARCHIVE).digest('hex');
const SHORT = BUILD_HASH.slice(0, 12);
const ARCHIVE_SRI = `sha512-${createHash('sha512').update(ARCHIVE).digest('base64')}`;
const SPEC = `file:./vendor/stitchdevkit/stitchdevkit-preview-${SHORT}.tgz`;
const PREVIEW_VERSION = '0.312.1';
const NPM_VERSION = '0.312.0';

async function previewConsumer(
  options: {
    receipt?: boolean;
    archive?: Uint8Array;
    devBackup?: boolean;
    manifestSpec?: string;
    peerDependencies?: Record<string, string>;
  } = {},
): Promise<string> {
  const root = await tempRoot('devkit-preview-consumer-');
  await writeFile(
    path.join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: 'sample-preview-consumer',
        private: true,
        type: 'module',
        scripts: { build: 'true', check: 'true', test: 'true' },
        dependencies: { zod: '^4.6.7' },
        devDependencies: { stitchdevkit: options.manifestSpec ?? SPEC },
        ...(options.peerDependencies
          ? { peerDependencies: options.peerDependencies }
          : {}),
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n.devkit/gates.json\n');
  await mkdir(path.join(root, 'vendor/stitchdevkit'), { recursive: true });
  await writeFile(
    path.join(root, `vendor/stitchdevkit/stitchdevkit-preview-${SHORT}.tgz`),
    options.archive ?? ARCHIVE,
  );
  await writeFile(
    path.join(root, 'bun.lock'),
    `${JSON.stringify(
      {
        lockfileVersion: 2,
        configVersion: 1,
        workspaces: {
          '': {
            name: 'sample-preview-consumer',
            dependencies: { zod: '^4.6.7' },
            devDependencies: { stitchdevkit: SPEC },
            ...(options.peerDependencies
              ? { peerDependencies: options.peerDependencies }
              : {}),
          },
        },
        packages: {
          stitchdevkit: [
            `stitchdevkit@${SPEC.slice('file:'.length)}`,
            {
              dependencies: { 'sample-sdk-dep': '1.0.0' },
              peerDependencies: { zod: '^4.6.7' },
            },
            ARCHIVE_SRI,
          ],
          'sample-sdk-dep': ['sample-sdk-dep@1.0.0', '', {}, VALID_NPM_INTEGRITY],
          zod: ['zod@4.6.7', '', {}, VALID_NPM_INTEGRITY],
        },
      },
      null,
      2,
    )}\n`,
  );
  await mkdir(path.join(root, '.devkit/previews'), { recursive: true });
  if (options.receipt !== false)
    await writeFile(
      path.join(root, '.devkit/previews/stitchdevkit.json'),
      `${JSON.stringify(
        {
          schema: 'package-preview/v1',
          name: 'stitchdevkit',
          version: PREVIEW_VERSION,
          archive: `vendor/stitchdevkit/stitchdevkit-preview-${SHORT}.tgz`,
          sha256: BUILD_HASH,
          npmVersion: NPM_VERSION,
          declaredSpecs: { 'package.json': NPM_VERSION },
          source: { commit: 'c'.repeat(40), dirty: true },
          installedAt: '2026-12-11T18:30:00.000Z',
        },
        null,
        2,
      )}\n`,
    );
  if (options.devBackup === true)
    await writeFile(path.join(root, '.devkit/dev-delivery-restore.json'), '{}\n');
  await writeInstalledSdkBoundary(root, PREVIEW_VERSION);
  requireProcessSync(['git', 'init', '-q'], root);
  requireProcessSync(['git', 'config', 'user.email', 'test@example.com'], root);
  requireProcessSync(['git', 'config', 'user.name', 'Test User'], root);
  requireProcessSync(['git', 'add', '.'], root);
  requireProcessSync(['git', 'commit', '-q', '-m', 'init'], root);
  return root;
}

const stubHead = async () => ({
  version: PREVIEW_VERSION,
  tagName: `v${PREVIEW_VERSION}`,
  archiveName: `stitchdevkit-${PREVIEW_VERSION}.tgz`,
  archiveUrl: new URL(`https://example.invalid/stitchdevkit-${PREVIEW_VERSION}.tgz`),
  archiveSha256: 'a'.repeat(64),
  archiveBytes: 128,
  metadataBytes: 64,
  repository: 'example/devkit',
});
const githubSource: GithubReleasesNodeUpdateSource = {
  kind: 'github-releases',
  repository: 'example/devkit',
};

describe('a consumer releases with a DevKit preview and returns to npm', () => {
  test('an intact preview is verified, said by doctor, and admitted by every release path', async () => {
    const root = await previewConsumer();
    const release = await verifyInstalledConsumerRelease(root);
    expect(release).toMatchObject({ source: 'npm', version: PREVIEW_VERSION });
    if (release.source === 'npm')
      expect(release.devDelivery).toMatchObject({
        kind: 'preview',
        buildHash: BUILD_HASH,
        backedUpVersion: NPM_VERSION,
        tarballRelativePath: `vendor/stitchdevkit/stitchdevkit-preview-${SHORT}.tgz`,
      });

    const doctor = await doctorConsumer({ root });
    expect(doctor.checks.find((check) => check.id === 'installed-release')).toMatchObject(
      {
        status: 'passed',
      },
    );
    const warning = doctor.checks.find((check) => check.id === 'devkit-preview-active');
    expect(warning).toMatchObject({ status: 'warning', blocking: false });
    expect(warning?.detail).toContain(
      `devkit consumer-update . --version ${PREVIEW_VERSION}`,
    );
    expect(doctor.checks.some((check) => check.id === 'dev-delivery-active')).toBe(false);
    expect(doctor.checks.some((check) => check.id === 'package-preview-active')).toBe(
      false,
    );

    await assertNoConsumerDevDeliveryForRelease(root);
  });

  test('a preview whose bytes, receipt or neighbour disagree is refused, by verification and by release', async () => {
    const tampered = await previewConsumer({
      archive: new Uint8Array(Buffer.from('another archive under the same name')),
    });
    await expect(verifyInstalledConsumerRelease(tampered)).rejects.toThrow(
      `names ${BUILD_HASH}`,
    );
    await expect(assertNoConsumerDevDeliveryForRelease(tampered)).rejects.toThrow(
      'release-devkit-preview-invalid',
    );

    const withoutReceipt = await previewConsumer({ receipt: false });
    await expect(assertNoConsumerDevDeliveryForRelease(withoutReceipt)).rejects.toThrow(
      'release-devkit-preview-invalid',
    );

    /* A manifest that still pins the npm version beside a receipt says how to make it a preview. */
    const pinnedToNpm = await previewConsumer({ manifestSpec: PREVIEW_VERSION });
    await expect(verifyInstalledConsumerRelease(pinnedToNpm)).rejects.toThrow(
      'devkit preview add <package-dir | archive.tgz> --confirm',
    );

    const beside = await previewConsumer({ devBackup: true });
    await expect(assertNoConsumerDevDeliveryForRelease(beside)).rejects.toThrow(
      'release-dev-delivery-refused',
    );
    const besideDoctor = await doctorConsumer({ root: beside });
    expect(
      besideDoctor.checks.some(
        (check) => check.id === 'legacy-preview-form' && check.blocking,
      ),
    ).toBe(true);
  });

  test('consumer-update takes the preview back to npm: the pin, the receipt and the archive', async () => {
    const root = await previewConsumer();
    const plan = await buildNpmUpdatePlan(
      openConsumerUpdateRun({
        request: { root, check: false },
        readGithubHead: stubHead,
      }),
      githubSource,
    );
    expect(plan).toMatchObject({
      mode: 'npm-update',
      installedVersion: NPM_VERSION,
      targetVersion: PREVIEW_VERSION,
      retireReceiptPath: path.join(root, '.devkit/previews/stitchdevkit.json'),
      retireArchivePath: path.join(
        root,
        `vendor/stitchdevkit/stitchdevkit-preview-${SHORT}.tgz`,
      ),
    });
    expect(plan.manifestUpdates[0]?.nextContent).toContain(
      `"stitchdevkit": "${PREVIEW_VERSION}"`,
    );
  });

  test('library with peerDependencies range alongside devDependencies preview passes verify, doctor, release guard, and consumer-update', async () => {
    const peerRange = `>=${NPM_VERSION} <1`;
    const root = await previewConsumer({
      peerDependencies: { stitchdevkit: peerRange },
    });
    const release = await verifyInstalledConsumerRelease(root);
    expect(release).toMatchObject({ source: 'npm', version: PREVIEW_VERSION });
    const doctor = await doctorConsumer({ root });
    expect(doctor.checks.find((check) => check.id === 'installed-release')).toMatchObject(
      { status: 'passed' },
    );
    expect(doctor.checks.find((check) => check.id === 'managed-packages')).toMatchObject({
      status: 'passed',
    });
    await assertNoConsumerDevDeliveryForRelease(root);

    const plan = await buildNpmUpdatePlan(
      openConsumerUpdateRun({
        request: { root, check: false },
        readGithubHead: stubHead,
      }),
      githubSource,
    );
    const updated = JSON.parse(plan.manifestUpdates[0]?.nextContent ?? '{}');
    expect(updated.devDependencies.stitchdevkit).toBe(PREVIEW_VERSION);
    expect(updated.peerDependencies.stitchdevkit).toBe(peerRange);

    /* Negative: a forbidden local dev-SDK file: spec placed in peerDependencies is still refused. */
    const forbiddenPeer = await previewConsumer({
      peerDependencies: { stitchdevkit: 'file:/tmp/dev-sdk/stitchdevkit-0.312.1.tgz' },
    });
    await expect(assertNoConsumerDevDeliveryForRelease(forbiddenPeer)).rejects.toThrow(
      'release-dev-delivery-refused',
    );
  });
});
