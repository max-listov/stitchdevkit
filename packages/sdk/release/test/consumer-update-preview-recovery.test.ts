import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { previewPackage } from '../../src/package-preview-add.ts';
import { CURRENT_PACKAGE_SUPPLY } from '../../src/package-supply-contract.ts';
import { releaseAfterMinimum } from '../../test/fixtures/suite-fixture.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';
import { startLocalNpmRegistry } from './fixtures/npm-release-registry.ts';

const tempRoot = temporaryRoots();

async function packFakeDevkit(work: string, version: string): Promise<string> {
  const src = path.join(work, `src-dk-${version}`);
  const out = path.join(work, `out-dk-${version}`);
  await mkdir(path.join(src, 'lib'), { recursive: true });
  await mkdir(out, { recursive: true });
  await writeFile(
    path.join(src, 'lib/package-imports.json'),
    JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} }),
  );
  await writeFile(
    path.join(src, 'package.json'),
    JSON.stringify({
      name: 'stitchdevkit',
      version,
      type: 'module',
      exports: { '.': './index.js' },
      devkitSupply: CURRENT_PACKAGE_SUPPLY,
      entrypoints: { update: './lib/entrypoints/update.js' },
    }),
  );
  await writeFile(path.join(src, 'index.js'), 'export const preview = true;\n');
  const packed = await runProcess(
    ['bun', 'pm', 'pack', '--destination', out, '--quiet'],
    src,
  );
  expect(packed.exitCode, packed.stderr).toBe(0);
  const [file] = (await readdir(out)).filter((entry) => entry.endsWith('.tgz'));
  return path.join(out, file ?? '');
}

describe('devkit consumer-update preview recovery and legacy cleanup', () => {
  test('recovers invalid preview without node_modules, cleans leftover legacy markers on exact semver, and switches same-version preview', async () => {
    const work = await tempRoot('consumer-update-preview-');
    const version = releaseAfterMinimum(1);
    const stateRoot = path.join(work, 'state');
    await mkdir(stateRoot, { recursive: true });
    const registry = await startLocalNpmRegistry(path.join(work, 'registry'), [version]);
    const profile: HostAppsProfile = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'development',
      stateRoot,
      surfaceUpdateSource: {
        kind: 'github-releases',
        repository: 'example/stitchdevkit',
      },
    };
    const readOriginProfile = async (): Promise<{
      status: 'missing';
      profilePath: string;
    }> => ({
      status: 'missing',
      profilePath: path.join(work, 'none.json'),
    });
    const common = {
      readOriginProfile,
      readProfile: async () => profile,
      readGithubHead: registry.githubHead(version),
      npmRegistry: registry.url,
    };
    try {
      const root = path.join(work, 'consumer');
      await mkdir(path.join(root, '.devkit/previews'), { recursive: true });
      await mkdir(path.join(root, 'vendor/stitchdevkit'), { recursive: true });
      await writeFile(
        path.join(root, '.devkit/gate.json'),
        JSON.stringify({
          schemaVersion: 1,
          commands: ['bun --version'],
          attestationPath: '.devkit/gate-attestation.json',
        }),
      );
      const fakeArchiveRel = `vendor/stitchdevkit/stitchdevkit-preview-${'a'.repeat(12)}.tgz`;
      await writeFile(path.join(root, fakeArchiveRel), 'stale');
      await writeFile(path.join(root, '.devkit/previews/stitchdevkit.json'), '{ corrupt');
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({
          name: 'c',
          private: true,
          devDependencies: { stitchdevkit: `file:./${fakeArchiveRel}` },
          overrides: { stitchdevkit: `file:./${fakeArchiveRel}` },
        }),
      );

      /* 1. Invalid preview (corrupt receipt, no node_modules) recovers cleanly to npm. */
      const recovered = await runConsumerUpdate({ ...common, request: { root } });
      expect(recovered.status).toBe('applied');
      expect(
        await lstatOrNull(path.join(root, '.devkit/previews/stitchdevkit.json')),
      ).toBeNull();
      expect(await lstatOrNull(path.join(root, fakeArchiveRel))).toBeNull();
      expect(
        JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).overrides,
      ).toBeUndefined();

      /* 2. Exact semver + leftover legacy markers cleans them up and skips "already at public npm". */
      await mkdir(path.join(root, '.devkit/dev-tarballs'), { recursive: true });
      await writeFile(path.join(root, '.devkit/dev-delivery-restore.json'), '{}');
      const cleaned = await runConsumerUpdate({ ...common, request: { root } });
      expect(cleaned.status).toBe('applied');
      expect(cleaned.detail).not.toContain('already at public npm');
      expect(await lstatOrNull(path.join(root, '.devkit/dev-tarballs'))).toBeNull();
      expect(
        await lstatOrNull(path.join(root, '.devkit/dev-delivery-restore.json')),
      ).toBeNull();

      /* 3. Same-version preview dry-run skips "already at public npm" and names switch from preview. */
      await writeFile(
        path.join(root, 'bunfig.toml'),
        `[install]\nregistry = "${registry.url}"\n`,
      );
      const dkPrev = await packFakeDevkit(work, version);
      await previewPackage({ consumerRoot: root, source: dkPrev, confirm: true });
      const drySame = await runConsumerUpdate({
        ...common,
        request: { root, check: true },
      });
      expect(drySame.status).toBe('dry-run');
      expect(drySame.detail).not.toContain('already at public npm');
      expect(drySame.detail).toContain('from preview to public npm');
    } finally {
      registry.close();
    }
  }, 120_000);
});
