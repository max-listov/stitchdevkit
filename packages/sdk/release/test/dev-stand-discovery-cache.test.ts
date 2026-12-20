import { describe, expect, spyOn, test } from 'bun:test';
import { link, mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { ownedByStand } from '../src/dev-stand/ownership-section.ts';
import {
  discoverManagedSystemdDevStands,
  loadDevStandPassportsByRoot,
} from '../src/host-apps/dev-stand-discovery.ts';
import {
  readHostAppDirectoryPresentationFromPassport,
  readHostAppReleasePresentation,
} from '../src/host-apps/presentation.ts';

const tempRoot = temporaryRoots();

function makePng(seed: number): Buffer {
  const buf = Buffer.alloc(1_024, seed & 0xff);
  const header = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
    0x44, 0x52, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x00, 0x08, 0x06, 0x00, 0x00,
    0x00,
  ]);
  header.copy(buf, 0);
  return buf;
}

const PNG_A = makePng(1);
const PNG_B = makePng(2);
const ASSET_REL = 'docs/presentation/face.png';

function passportJson(project: string) {
  return {
    schemaVersion: 1,
    identity: {
      repositoryId: `example/${project}`,
      project,
      productName: 'Shop',
    },
    presentation: {
      version: 1,
      icon: 'lucide:box',
      asset: ASSET_REL,
    },
  };
}

function renderStandUnit(standId: string, roleId: string, workDir: string): string {
  return ownedByStand(
    [
      '[Unit]',
      'Description=Shop dev web',
      '[Service]',
      `WorkingDirectory=${workDir}`,
      'ExecStart=/usr/bin/bun run dev',
    ],
    standId,
    roleId,
    workDir,
  ).contents;
}

async function makeStandFixture(root: string) {
  const unitDir = path.join(root, 'systemd');
  const workDir = path.join(root, 'checkout');
  const profileFile = path.join(root, 'apps-profile.json');
  await mkdir(unitDir, { recursive: true });
  await mkdir(path.join(workDir, 'docs/presentation'), { recursive: true });
  const unitFile = path.join(unitDir, 'shop-dev-web.service');
  await writeFile(unitFile, renderStandUnit('shop-dev', 'web', workDir));
  await writeFile(
    path.join(unitDir, 'other.service'),
    '[Unit]\nDescription=Other\n[Service]\nExecStart=/bin/true\n',
  );
  const passportFile = path.join(workDir, '.passport.json');
  await writeFile(passportFile, JSON.stringify(passportJson('shop')));
  const logoFile = path.join(workDir, ASSET_REL);
  await writeFile(logoFile, PNG_A);
  return { profileFile, unitDir, unitFile, workDir, passportFile, logoFile };
}

describe('dev-stand discovery and presentation stat-fingerprint caches', () => {
  test('warm unit discovery skips re-reading unchanged unit files and invalidates on edits, ctime changes and symlinks', async () => {
    const root = await tempRoot('devkit-dev-stand-cache-');
    const fixture = await makeStandFixture(root);

    const first = await discoverManagedSystemdDevStands({
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
    });
    expect(first.errors).toEqual([]);
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]?.unit).toBe('shop-dev-web.service');
    expect(first.entries[0]?.roleId).toBe('web');

    const boundedFile = await loadOnDemand(() => import('../../src/bounded-file.ts'));
    const readSpy = spyOn(boundedFile, 'readBoundedRegularBytes');
    try {
      const warm = await discoverManagedSystemdDevStands({
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      });
      expect(warm).toEqual(first);
      expect(readSpy).toHaveBeenCalledTimes(0);

      /* Positive control: same-size rewrite with restored mtime invalidates because ctimeNs changed. */
      const frozen = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
      await utimes(fixture.unitFile, frozen, frozen);
      const beforeRewrite = await discoverManagedSystemdDevStands({
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      });
      expect(beforeRewrite.entries[0]?.roleId).toBe('web');
      const beforeCalls = readSpy.mock.calls.length;

      const updated = renderStandUnit('shop-dev', 'api', fixture.workDir);
      expect(updated.length).toBe(
        renderStandUnit('shop-dev', 'web', fixture.workDir).length,
      );
      await writeFile(fixture.unitFile, updated);
      await utimes(fixture.unitFile, frozen, frozen);
      const afterEdit = await discoverManagedSystemdDevStands({
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      });
      expect(afterEdit.entries[0]?.roleId).toBe('api');
      expect(readSpy.mock.calls.length).toBeGreaterThan(beforeCalls);

      /* Replacing a unit file with a symlink misses the cache and drops it from discovery. */
      const externalUnit = path.join(root, 'external.service');
      await rename(fixture.unitFile, externalUnit);
      await symlink(externalUnit, fixture.unitFile);
      const afterSymlink = await discoverManagedSystemdDevStands({
        profileFile: fixture.profileFile,
        systemdUnitDir: fixture.unitDir,
      });
      expect(afterSymlink.entries).toEqual([]);
    } finally {
      readSpy.mockRestore();
    }
  });

  test('warm passport and presentation asset reads skip redundant hashing and invalidate on asset edits or symlinks', async () => {
    const root = await tempRoot('devkit-presentation-cache-');
    const fixture = await makeStandFixture(root);
    const { entries } = await discoverManagedSystemdDevStands({
      profileFile: fixture.profileFile,
      systemdUnitDir: fixture.unitDir,
    });

    const firstMap = await loadDevStandPassportsByRoot(entries);
    const firstPassport = firstMap.get(fixture.workDir);
    expect(firstPassport?.projectId).toBe('shop');
    const firstSha =
      firstPassport?.presentation?.presentation.asset?.status === 'available'
        ? firstPassport.presentation.presentation.asset.sha256
        : null;
    expect(firstSha).toBeString();

    const assetModule = await loadOnDemand(
      () => import('../../quality/src/passport-presentation.ts'),
    );
    const assetSpy = spyOn(assetModule, 'readProjectPresentationAsset');
    try {
      const warmMap = await loadDevStandPassportsByRoot(entries);
      expect(warmMap.get(fixture.workDir)).toEqual(firstPassport);
      expect(assetSpy).toHaveBeenCalledTimes(0);

      /* Positive control: changing the logo file invalidates the digest cache and recomputes sha256. */
      await writeFile(fixture.logoFile, PNG_B);
      const afterLogoMap = await loadDevStandPassportsByRoot(entries);
      const afterLogo = afterLogoMap.get(fixture.workDir);
      const secondSha =
        afterLogo?.presentation?.presentation.asset?.status === 'available'
          ? afterLogo.presentation.presentation.asset.sha256
          : null;
      expect(secondSha).toBeString();
      expect(secondSha).not.toBe(firstSha);
      expect(assetSpy.mock.calls.length).toBeGreaterThan(0);

      /* Replacing the logo with a symlink invalidates the cache and reports asset refusal. */
      const externalLogo = path.join(root, 'external-logo.png');
      await rename(fixture.logoFile, externalLogo);
      await symlink(externalLogo, fixture.logoFile);
      const afterSymlink = await readHostAppDirectoryPresentationFromPassport(
        fixture.workDir,
        '0'.repeat(40),
        passportJson('shop'),
      );
      expect(afterSymlink?.presentation.asset?.status).toBe('unavailable');
      await rm(fixture.logoFile);
      await rename(externalLogo, fixture.logoFile);
    } finally {
      assetSpy.mockRestore();
    }
  });

  test('release presentation cache skips re-reading unchanged release passport and logo, and invalidates on edits', async () => {
    const root = await tempRoot('devkit-release-pres-cache-');
    const sha = 'a'.repeat(40);
    const releaseDir = path.join(root, 'releases', sha);
    await mkdir(path.join(releaseDir, 'docs/presentation'), { recursive: true });
    await writeFile(
      path.join(releaseDir, '.passport.json'),
      JSON.stringify(passportJson('shop')),
    );
    const logoFile = path.join(releaseDir, ASSET_REL);
    await writeFile(logoFile, PNG_A);

    const first = await readHostAppReleasePresentation(root, sha);
    expect(first?.presentation.asset?.status).toBe('available');
    const firstSha =
      first?.presentation.asset?.status === 'available'
        ? first.presentation.asset.sha256
        : null;

    const boundedFile = await loadOnDemand(() => import('../../src/bounded-file.ts'));
    const readSpy = spyOn(boundedFile, 'readBoundedRegularBytes');
    try {
      const warm = await readHostAppReleasePresentation(root, sha);
      expect(warm).toEqual(first);
      expect(readSpy).toHaveBeenCalledTimes(0);

      await writeFile(logoFile, PNG_B);
      const afterLogo = await readHostAppReleasePresentation(root, sha);
      const secondSha =
        afterLogo?.presentation.asset?.status === 'available'
          ? afterLogo.presentation.asset.sha256
          : null;
      expect(secondSha).not.toBe(firstSha);
      expect(readSpy.mock.calls.length).toBeGreaterThan(0);

      /* Build-workspace hard-linked release files hit the cache on warm reads and invalidate immediately on a 3rd link. */
      const workspaceDir = path.join(root, 'build-workspace');
      await mkdir(path.join(workspaceDir, 'docs/presentation'), { recursive: true });
      await link(
        path.join(releaseDir, '.passport.json'),
        path.join(workspaceDir, '.passport.json'),
      );
      await link(logoFile, path.join(workspaceDir, ASSET_REL));

      const linkedFirst = await readHostAppReleasePresentation(root, sha);
      expect(linkedFirst?.presentation.asset?.status).toBe('available');
      const callsBeforeWarm = readSpy.mock.calls.length;
      const linkedWarm = await readHostAppReleasePresentation(root, sha);
      expect(linkedWarm).toEqual(linkedFirst);
      expect(readSpy.mock.calls.length).toBe(callsBeforeWarm);

      const outsideDir = await tempRoot('devkit-release-pres-cache-outside-');
      await link(
        path.join(releaseDir, '.passport.json'),
        path.join(outsideDir, 'extra-passport.json'),
      );
      const afterThirdLink = await readHostAppReleasePresentation(root, sha);
      expect(afterThirdLink?.presentation).toEqual({
        icon: null,
        asset: { status: 'unavailable', reason: 'hard-linked' },
      });
    } finally {
      readSpy.mockRestore();
    }
  });
});
