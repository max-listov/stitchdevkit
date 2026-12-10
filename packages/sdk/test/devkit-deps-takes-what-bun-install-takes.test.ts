import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { readRegistryConfig } from '../src/deps/registry-config.ts';
import { parseMinimumReleaseAge } from '../src/deps/release-age.ts';
import type {
  RegistryMetadataFetcher,
  RegistryPackageMetadata,
} from '../src/deps/stable-registry.ts';
import { type DepsCommandRunner, upgradeDependencies } from '../src/deps/upgrade.ts';
import {
  DepsUpgradeRestoreFailed,
  DepsUpgradeRolledBack,
} from '../src/deps/upgrade-rollback.ts';
import { chooseUpgradeTarget } from '../src/deps/upgrade-target.ts';

/*
 * `devkit-deps` chooses versions `bun install` then takes: it reads the configuration where Bun
 * reads it and as Bun reads it, holds back what Bun's quarantine of fresh versions would refuse,
 * holds what an override decides, names what it does not rewrite, and when the install fails
 * after the manifests were written, puts the manifests and lockfiles back.
 */

const temp = temporaryRoots();
const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

async function tree(files: Record<string, string>): Promise<string> {
  const root = await temp('devkit-deps-bun-');
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
  return root;
}

const manifest = (fields: Record<string, unknown>) =>
  `${JSON.stringify({ name: 'shop', private: true, ...fields }, null, 2)}\n`;

/** A registry that answers from `packages`, and the options each document was asked with. */
function registry(packages: Readonly<Record<string, RegistryPackageMetadata>>) {
  const asked: { name: string; publishTimes: boolean }[] = [];
  const fetcher: RegistryMetadataFetcher = async (name, options) => {
    asked.push({ name, publishTimes: options?.publishTimes === true });
    const document = packages[name];
    if (document === undefined) throw new Error(`unexpected lookup: ${name}`);
    return document;
  };
  return { fetcher, asked };
}

/**
 * A runner whose `bun install` fails after it rewrote the lockfile, as a refused install leaves it,
 * and after whatever else `during` does to the tree.
 */
function failingInstall(
  root: string,
  during: { lockfile: boolean; also?: () => Promise<void> } = { lockfile: true },
): DepsCommandRunner {
  return async ({ argv }) => {
    if (argv.includes('install')) {
      if (during.lockfile) await writeFile(path.join(root, 'bun.lock'), 'half-written');
      await during.also?.();
    }
    return {
      exitCode: argv.includes('install') ? 1 : 0,
      signal: null,
      descendantsStopped: false,
      stdout: new Uint8Array(),
      stderr: new TextEncoder().encode(
        'error: No version matching "^2.0.0" found for specifier "fresh"',
      ),
    };
  };
}

describe('the configuration is read where and as bun install reads it', () => {
  test('a symbolic-linked ~/.npmrc is followed, an empty bunfig.toml is empty, an unreadable file is passed over and named', async () => {
    const home = await temp('devkit-deps-home-');
    const dotfiles = await temp('devkit-deps-dotfiles-');
    await writeFile(
      path.join(dotfiles, 'npmrc'),
      'registry=https://registry.example.test/\n',
    );
    await symlink(path.join(dotfiles, 'npmrc'), path.join(home, '.npmrc'));
    await mkdir(path.join(home, '.bunfig.toml'));
    const root = await tree({ 'package.json': manifest({}), 'bunfig.toml': '' });
    const config = await readRegistryConfig({
      installRoot: root,
      environment: { HOME: home },
    });
    expect(config.defaultRegistry.url).toBe('https://registry.example.test');
    expect(config.releaseAge).toBeNull();
    expect(config.unread).toEqual([
      { file: path.join(home, '.bunfig.toml'), reason: 'not a regular file' },
    ]);
  });

  test('the age takes the forms bun install takes and refuses the ones it refuses', () => {
    const source = { file: 'bunfig.toml', key: 'install.minimumReleaseAge' };
    expect(parseMinimumReleaseAge(259_200, source)).toBe(259_200);
    expect(parseMinimumReleaseAge('3d', source)).toBe(259_200);
    expect(parseMinimumReleaseAge('3 d', source)).toBe(259_200);
    expect(parseMinimumReleaseAge('12 hours', source)).toBe(43_200);
    expect(parseMinimumReleaseAge('1.5h', source)).toBe(5_400);
    expect(parseMinimumReleaseAge('2 weeks', source)).toBe(1_209_600);
    expect(parseMinimumReleaseAge('90m', source)).toBe(5_400);
    expect(parseMinimumReleaseAge('1e3', source)).toBe(1_000);
    expect(parseMinimumReleaseAge('+.5e1', source)).toBe(5);
    for (const refused of ['3 Days', '1y', '500ms', ' 3d ', -5, 'bogus'])
      expect(() => parseMinimumReleaseAge(refused, source), String(refused)).toThrow(
        'deps-registry-config-invalid: bunfig.toml: install.minimumReleaseAge is',
      );
  });

  test('every age form is taken or refused as the bun install running this test takes or refuses it', async () => {
    const source = { file: 'bunfig.toml', key: 'install.minimumReleaseAge' };
    const home = await temp('devkit-deps-age-home-');
    const forms = [
      ...['0', '1e3', '1E3', '1.5e2', '1e-3', '1e+3', '+5', '.5', '5.', '1.5'],
      ...['90m', '5.5h', '.5d', '5.w', '5 h', '5\th', '2 weeks'],
      ...['garbage', '1e3d', '5e1m', '1.5e2s', ' 5', '5 ', 'inf', 'Infinity', 'nan'],
      ...['-5', '-1h', '0x10', '1_000', '5D', '5 Hours', '1.2.3h', 'h', ''],
    ];
    const disagreements: string[] = [];
    let refusedByBun = 0;
    for (const form of forms) {
      const root = await tree({
        'package.json': manifest({}),
        'bunfig.toml': `[install]\nminimumReleaseAge = ${JSON.stringify(form)}\n`,
      });
      const bun = await runProcess([process.execPath, 'install'], root, {
        environmentWith: { HOME: home },
        timeoutMs: 60_000,
      });
      const takenByBun = bun.exitCode === 0;
      if (!takenByBun) refusedByBun += 1;
      let takenByDevkit = true;
      try {
        parseMinimumReleaseAge(form, source);
      } catch {
        takenByDevkit = false;
      }
      if (takenByBun !== takenByDevkit)
        disagreements.push(
          `${JSON.stringify(form)}: bun ${takenByBun ? 'takes' : 'refuses'} it, devkit-deps ${takenByDevkit ? 'takes' : 'refuses'} it`,
        );
    }
    /* Both answers were seen, so the comparison judged something. */
    expect(refusedByBun).toBeGreaterThan(0);
    expect(refusedByBun).toBeLessThan(forms.length);
    expect(disagreements).toEqual([]);
  }, 120_000);
});

describe('a version bun install would hold back as too fresh is not chosen', () => {
  const FRESH: RegistryPackageMetadata = {
    'dist-tags': { latest: '2.0.0' },
    versions: { '1.0.0': {}, '1.1.0': {}, '2.0.0': {} },
    time: { '1.0.0': at(30), '1.1.0': at(10), '2.0.0': at(1) },
  };

  test('the newest version old enough is the target, the plan reads publish times, and a younger one is named when nothing qualifies', async () => {
    const root = await tree({
      'package.json': manifest({ dependencies: { fresh: '^1.0.0' } }),
      'bunfig.toml': '[install]\nminimumReleaseAge = "3d"\n',
    });
    const answered = registry({ fresh: FRESH });
    const plan = await upgradeDependencies({
      cwd: root,
      dryRun: true,
      environment: { HOME: await temp('devkit-deps-home-') },
      fetchRegistryMetadata: answered.fetcher,
      now: () => NOW,
    });
    expect(plan.changes.map((change) => [change.packageName, change.to])).toEqual([
      ['fresh', '^1.1.0'],
    ]);
    expect(answered.asked).toEqual([{ name: 'fresh', publishTimes: true }]);

    const atNewestOld = await tree({
      'package.json': manifest({ dependencies: { fresh: '^1.1.0' } }),
      'bunfig.toml': '[install]\nminimumReleaseAge = 259200\n',
    });
    const held = await upgradeDependencies({
      cwd: atNewestOld,
      dryRun: true,
      environment: { HOME: await temp('devkit-deps-home-') },
      fetchRegistryMetadata: registry({ fresh: FRESH }).fetcher,
      now: () => NOW,
    });
    expect(held.changes).toEqual([]);
    expect(held.held.map((entry) => entry.reason)).toEqual([
      `no version above 1.1.0 is old enough for install.minimumReleaseAge 259200 s (${path.join(atNewestOld, 'bunfig.toml')} (install.minimumReleaseAge)): 2.0.0 was published ${at(1)}`,
    ]);
  });

  test('an excluded package or version passes, as bun install lets it pass', async () => {
    for (const excludes of ['"fresh"', '"fresh@2.0.0"', '"fresh@1.9.0 || 2.0.0"']) {
      const root = await tree({
        'package.json': manifest({ dependencies: { fresh: '^1.1.0' } }),
        'bunfig.toml': `[install]\nminimumReleaseAge = "3d"\nminimumReleaseAgeExcludes = [${excludes}]\n`,
      });
      const plan = await upgradeDependencies({
        cwd: root,
        dryRun: true,
        environment: { HOME: await temp('devkit-deps-home-') },
        fetchRegistryMetadata: registry({ fresh: FRESH }).fetcher,
        now: () => NOW,
      });
      expect(
        plan.changes.map((change) => change.to),
        excludes,
      ).toEqual(['^2.0.0']);
    }
  });

  test('negative control: without an age the newest version is the target and no publish times are asked for', async () => {
    const root = await tree({
      'package.json': manifest({ dependencies: { fresh: '^1.0.0' } }),
      'bunfig.toml': '[install]\nminimumReleaseAge = 0\n',
    });
    const answered = registry({ fresh: FRESH });
    const plan = await upgradeDependencies({
      cwd: root,
      dryRun: true,
      environment: { HOME: await temp('devkit-deps-home-') },
      fetchRegistryMetadata: answered.fetcher,
      now: () => NOW,
    });
    expect(plan.changes.map((change) => change.to)).toEqual(['^2.0.0']);
    expect(answered.asked).toEqual([{ name: 'fresh', publishTimes: false }]);
  });
});

describe('a failed install leaves the project as it was', () => {
  test('the manifests and the lockfile are put back to their bytes when bun install fails after the write', async () => {
    const original = manifest({ dependencies: { fresh: '^1.0.0' } });
    const lockBefore = `${JSON.stringify({ lockfileVersion: 1, workspaces: { '': { name: 'shop', dependencies: { fresh: '^1.0.0' } } }, packages: { fresh: ['fresh@1.0.0', '', {}, 'sha512-x'] } }, null, 2)}\n`;
    const root = await tree({ 'package.json': original, 'bun.lock': lockBefore });
    await chmod(path.join(root, 'package.json'), 0o640);
    await expect(
      upgradeDependencies({
        cwd: root,
        environment: { HOME: await temp('devkit-deps-home-') },
        fetchRegistryMetadata: registry({
          fresh: {
            'dist-tags': { latest: '2.0.0' },
            versions: { '1.0.0': {}, '2.0.0': {} },
          },
        }).fetcher,
        runCommand: failingInstall(root),
      }),
    ).rejects.toThrow(
      `deps-upgrade-rolled-back: the upgrade failed after it began writing the manifests, and ${path.join(root, 'package.json')}, ${path.join(root, 'bun.lock')} are back to their bytes before it;`,
    );
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(original);
    expect(await readFile(path.join(root, 'bun.lock'), 'utf8')).toBe(lockBefore);
    expect((await Bun.file(path.join(root, 'package.json')).stat()).mode & 0o777).toBe(
      0o640,
    );
  });
});

describe('a failed upgrade puts back what it changed, and only that', () => {
  const fresh = {
    fresh: { 'dist-tags': { latest: '2.0.0' }, versions: { '1.0.0': {}, '2.0.0': {} } },
  };
  const workspace = { name: 'shop', dependencies: { fresh: '^1.0.0' } };
  const lockBefore = `${JSON.stringify(
    {
      lockfileVersion: 1,
      workspaces: { '': workspace, 'packages/a': workspace },
      packages: { fresh: ['fresh@1.0.0', '', {}, 'sha512-x'] },
    },
    null,
    2,
  )}\n`;

  test('a file the upgrade did not change is left as it is, not written again', async () => {
    const original = manifest({ dependencies: { fresh: '^1.0.0' } });
    const root = await tree({ 'package.json': original, 'bun.lock': lockBefore });
    const lockInode = (await stat(path.join(root, 'bun.lock'))).ino;
    await expect(
      upgradeDependencies({
        cwd: root,
        environment: { HOME: await temp('devkit-deps-home-') },
        fetchRegistryMetadata: registry(fresh).fetcher,
        runCommand: failingInstall(root, { lockfile: false }),
      }),
    ).rejects.toThrow('deps-upgrade-rolled-back:');
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(original);
    /* The same file, not a copy of its bytes: nothing about it changed, so nothing replaced it. */
    expect((await stat(path.join(root, 'bun.lock'))).ino).toBe(lockInode);
  });

  test('one file put back is said in the singular, and nothing put back is said as such', () => {
    const cause = new Error('install failed');
    expect(new DepsUpgradeRolledBack(['/p/package.json'], cause).message).toContain(
      'and /p/package.json is back to its bytes before it;',
    );
    expect(new DepsUpgradeRolledBack([], cause).message).toContain(
      'and no manifest or lockfile had changed;',
    );
    expect(
      new DepsUpgradeRestoreFailed(
        { restored: ['/p/bun.lock'], failed: [{ file: '/p/a/package.json', cause }] },
        cause,
      ).message,
    ).toEndWith('; /p/bun.lock is back to its bytes before it');
  });

  test('every changed file is put back that can be, and the one that cannot is named alone', async () => {
    const rootManifest = manifest({
      workspaces: ['packages/*'],
      dependencies: { fresh: '^1.0.0' },
    });
    const root = await tree({
      'package.json': rootManifest,
      'packages/a/package.json': manifest({ dependencies: { fresh: '^1.0.0' } }),
      'bun.lock': lockBefore,
    });
    const failure = upgradeDependencies({
      cwd: root,
      environment: { HOME: await temp('devkit-deps-home-') },
      fetchRegistryMetadata: registry(fresh).fetcher,
      /* The workspace directory goes away under the install, so its manifest cannot be written back. */
      runCommand: failingInstall(root, {
        lockfile: true,
        also: () =>
          rename(path.join(root, 'packages/a'), path.join(root, 'packages/gone')),
      }),
    });
    await expect(failure).rejects.toThrow(
      `deps-upgrade-restore-failed: the upgrade failed after it began writing the manifests, and ${path.join(root, 'packages/a/package.json')} could not be put back`,
    );
    await expect(failure).rejects.toThrow(
      `${path.join(root, 'package.json')}, ${path.join(root, 'bun.lock')} are back to their bytes before it`,
    );
    /* A failure on one file does not leave the files after it as the upgrade wrote them. */
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(rootManifest);
    expect(await readFile(path.join(root, 'bun.lock'), 'utf8')).toBe(lockBefore);
  });
});

describe('what the plan does not rewrite, it names', () => {
  test('an overridden dependency is held, and overrides, resolutions, catalogs and peer ranges are named with why', async () => {
    const root = await tree({
      'package.json': manifest({
        workspaces: { packages: [], catalog: { react: '^18.0.0' } },
        dependencies: { over: '^1.0.0', moving: '^1.0.0', react: 'catalog:' },
        peerDependencies: { moving: '^1.0.0', stays: '^1.0.0' },
        overrides: { over: '1.2.0' },
        resolutions: { '**/@scope/deep': '3.0.0' },
      }),
    });
    const plan = await upgradeDependencies({
      cwd: root,
      dryRun: true,
      environment: { HOME: await temp('devkit-deps-home-') },
      fetchRegistryMetadata: registry({
        moving: {
          'dist-tags': { latest: '2.0.0' },
          versions: { '1.0.0': {}, '2.0.0': {} },
        },
      }).fetcher,
    });
    expect(plan.changes.map((change) => [change.packageName, change.to])).toEqual([
      ['moving', '^2.0.0'],
    ]);
    expect(plan.held.map((entry) => [entry.packageName, entry.reason])).toEqual([
      [
        'over',
        "overridden by overrides.over = 1.2.0 in package.json: bun install takes the override's version, whatever this range says",
      ],
    ]);
    expect(plan.skipped.map((entry) => [entry.section, entry.packageName])).toEqual([
      ['catalog', 'react'],
      ['dependencies', 'react'],
      ['overrides', 'over'],
      ['peerDependencies', 'moving'],
      ['peerDependencies', 'stays'],
      ['resolutions', '**/@scope/deep'],
    ]);
    const peer = (name: string) =>
      plan.skipped.find(
        (entry) => entry.section === 'peerDependencies' && entry.packageName === name,
      )?.reason;
    expect(peer('moving')).toContain(
      'this plan moves its own dependencies copy to 2.0.0, which the range excludes: widen it by hand',
    );
    expect(peer('stays')).not.toContain('this plan moves');
  });
});

describe('nothing above the latest tag, whatever the tag is', () => {
  test('a deprecated or prerelease latest still bounds the target', () => {
    expect(
      chooseUpgradeTarget({
        current: '1.0.0',
        metadata: {
          'dist-tags': { latest: '2.1.0' },
          versions: {
            '1.0.0': {},
            '2.0.0': {},
            '2.1.0': { deprecated: 'use 2.0.0' },
            '3.0.0': {},
          },
        },
      }),
    ).toEqual({ kind: 'upgrade', version: '2.0.0' });
    expect(
      chooseUpgradeTarget({
        current: '7.10.1',
        metadata: {
          'dist-tags': { latest: '8.0.0-rc.40' },
          versions: { '7.10.1': {}, '7.10.2': {}, '8.0.0-rc.40': {}, '8.0.0': {} },
        },
      }),
    ).toEqual({ kind: 'upgrade', version: '7.10.2' });
    expect(
      chooseUpgradeTarget({
        current: '2.0.0',
        metadata: {
          'dist-tags': { latest: '2.1.0' },
          versions: { '2.0.0': {}, '2.1.0': { deprecated: 'broken' }, '3.0.0': {} },
        },
      }),
    ).toEqual({
      kind: 'stay',
      reason:
        'no stable, non-deprecated version above 2.0.0 (latest 2.1.0 is deprecated)',
    });
  });
});
