import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  DEVKIT_PACKAGE_NAME,
  requireExitZero,
  runFiniteCommand,
} from '../../src/index.ts';
import {
  CURRENT_PACKAGE_SUPPLY,
  PACKAGE_IMPORT_INVENTORY,
  PACKED_UPDATER_BIN,
} from '../../src/package-supply-contract.ts';
import { createNpmUpdateBackup } from '../src/consumer-update/npm-update-backup.ts';
import {
  NPM_UPDATE_BACKUP_JOURNAL_FILE,
  NPM_UPDATE_BACKUP_PREFIX,
  NPM_UPDATE_CLEANUP_PREFIX,
  NPM_UPDATE_PREPARING_PREFIX,
} from '../src/consumer-update/npm-update-backup-inspect.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';

const tempRoot = temporaryRoots();

const writeNested = async (file: string, content: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};

function manifestJson(name: string, spec: string): string {
  return `${JSON.stringify({ name, private: true, devDependencies: { [DEVKIT_PACKAGE_NAME]: spec } }, null, 2)}\n`;
}

async function startLocalNpmRegistry(
  workRoot: string,
  versions: readonly string[],
): Promise<{ url: string; close: () => void }> {
  const tarballs = new Map<string, { bytes: Uint8Array; integrity: string }>();
  for (const version of versions) {
    const pkgDir = path.join(workRoot, `pkg-${version}`);
    await mkdir(path.join(pkgDir, 'lib/entrypoints'), { recursive: true });
    await writeFile(
      path.join(pkgDir, 'package.json'),
      `${JSON.stringify({
        name: DEVKIT_PACKAGE_NAME,
        version,
        type: 'module',
        main: './index.js',
        entrypoints: { update: PACKED_UPDATER_BIN },
        devkitSupply: CURRENT_PACKAGE_SUPPLY,
        dependencies: {},
      })}\n`,
    );
    await writeFile(
      path.join(pkgDir, 'index.js'),
      `export const version = '${version}';\n`,
    );
    await writeFile(path.join(pkgDir, 'lib/entrypoints/update.js'), '// updater stub\n');
    await writeFile(
      path.join(pkgDir, PACKAGE_IMPORT_INVENTORY),
      `${JSON.stringify({ schema: 'devkit-package-imports/v1', imports: {} })}\n`,
    );
    const packed = await runFiniteCommand({
      argv: ['bun', 'pm', 'pack', '--destination', workRoot, '--quiet'],
      cwd: pkgDir,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 1024 * 1024 } },
      timeoutMs: 60_000,
    });
    requireExitZero(packed, 'pack fake devkit');
    const bytes = new Uint8Array(
      await readFile(path.join(workRoot, `${DEVKIT_PACKAGE_NAME}-${version}.tgz`)),
    );
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    tarballs.set(version, { bytes, integrity });
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const base = `http://127.0.0.1:${server.port}`;
      if (url.pathname === `/${DEVKIT_PACKAGE_NAME}`) {
        const versionsMap: Record<string, unknown> = {};
        for (const [version, entry] of tarballs) {
          versionsMap[version] = {
            name: DEVKIT_PACKAGE_NAME,
            version,
            dependencies: {},
            dist: {
              tarball: `${base}/tarballs/${DEVKIT_PACKAGE_NAME}-${version}.tgz`,
              integrity: entry.integrity,
            },
          };
        }
        return Response.json({
          name: DEVKIT_PACKAGE_NAME,
          'dist-tags': { latest: versions.at(-1) },
          versions: versionsMap,
        });
      }
      const match = /^\/tarballs\/stitchdevkit-([0-9]+\.[0-9]+\.[0-9]+)\.tgz$/.exec(
        url.pathname,
      );
      const entry = match?.[1] ? tarballs.get(match[1]) : undefined;
      return entry
        ? new Response(Buffer.from(entry.bytes), {
            headers: { 'content-type': 'application/gzip' },
          })
        : new Response('not found', { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) };
}

async function createConsumerFixture(prefix: string, name: string, spec: string) {
  const workRoot = await tempRoot(prefix);
  const consumerRoot = path.join(workRoot, 'consumer');
  const registryRoot = path.join(workRoot, 'registry');
  const stateRoot = path.join(workRoot, 'state');
  await mkdir(path.join(consumerRoot, '.devkit'), { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    path.join(consumerRoot, '.devkit/gate.json'),
    JSON.stringify({
      schemaVersion: 1,
      commands: ['bun --version'],
      attestationPath: '.devkit/gate-attestation.json',
    }),
  );
  const packageText = manifestJson(name, spec);
  await writeFile(path.join(consumerRoot, 'package.json'), packageText);
  const profile: HostAppsProfile = {
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    nodeId: 'test-node',
    environment: 'development',
    stateRoot,
    surfaceUpdateSource: { kind: 'github-releases', repository: 'example/stitchdevkit' },
  };
  const common = {
    readOriginProfile: async (): Promise<{ status: 'missing'; profilePath: string }> => ({
      status: 'missing',
      profilePath: path.join(workRoot, 'missing-origin.json'),
    }),
    readProfile: async () => profile,
  };
  return { workRoot, consumerRoot, registryRoot, packageText, common };
}

async function listNpmBackupEntries(consumerRoot: string): Promise<string[]> {
  const entries = await readdir(path.join(consumerRoot, '.devkit'));
  return entries.filter(
    (name) =>
      name.startsWith(NPM_UPDATE_BACKUP_PREFIX) ||
      name.startsWith(NPM_UPDATE_PREPARING_PREFIX) ||
      name.startsWith(NPM_UPDATE_CLEANUP_PREFIX),
  );
}

async function simulateMidInstallCrash(input: {
  consumerRoot: string;
  name: string;
  targetVersion: string;
  extraFiles?: readonly string[];
}): Promise<string> {
  const backup = await createNpmUpdateBackup({
    consumerRoot: input.consumerRoot,
    targetVersion: input.targetVersion,
    files: [
      path.join(input.consumerRoot, 'package.json'),
      path.join(input.consumerRoot, 'bun.lock'),
      ...(input.extraFiles ?? []),
    ],
    installRoots: [input.consumerRoot],
  });
  const mod = backup.moduleTargets[0];
  if (mod?.existed) await rename(mod.modulesPath, mod.backupPath);
  await writeFile(
    path.join(input.consumerRoot, 'package.json'),
    manifestJson(input.name, input.targetVersion),
  );
  return backup.backupRoot;
}

describe('devkit consumer-update npm crash recovery', () => {
  test('atomically restores a journaled leftover backup after simulated SIGKILL and refuses --check without mutating', async () => {
    const fx = await createConsumerFixture(
      'consumer-npm-crash-journal-',
      'example-crash-recovery',
      '0.296.0',
    );
    const registry = await startLocalNpmRegistry(fx.registryRoot, ['0.296.0', '0.297.0']);
    try {
      const initial = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: '0.296.0' },
        npmRegistry: registry.url,
      });
      expect(initial.status).toBe('applied');

      await writeNested(
        path.join(fx.consumerRoot, 'node_modules/crash-sentinel/index.js'),
        'export const survivedCrash = true;\n',
      );
      const pkgBefore = await readFile(
        path.join(fx.consumerRoot, 'package.json'),
        'utf8',
      );
      const lockBefore = await readFile(path.join(fx.consumerRoot, 'bun.lock'), 'utf8');

      const backup1Root = await simulateMidInstallCrash({
        consumerRoot: fx.consumerRoot,
        name: 'example-crash-recovery',
        targetVersion: '0.297.0',
      });
      await writeFile(path.join(fx.consumerRoot, 'bun.lock'), 'corrupted-mid-install\n');
      await writeNested(
        path.join(fx.consumerRoot, 'node_modules/partial-install/index.js'),
        'export const partial = true;\n',
      );

      /* Negative control: --check refuses with named reason and recovery command without modifying disk. */
      const preview = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, check: true, version: '0.297.0' },
        npmRegistry: registry.url,
      });
      expect(preview.status).toBe('failed');
      expect(preview.detail).toContain('consumer-update-npm-incomplete-backup');
      expect(preview.detail).toContain(path.basename(backup1Root));
      expect(preview.detail).toContain('devkit consumer-update');
      expect((await listNpmBackupEntries(fx.consumerRoot)).length).toBe(1);
      expect(
        await Bun.file(
          path.join(fx.consumerRoot, 'node_modules/partial-install/index.js'),
        ).exists(),
      ).toBe(true);

      /* Positive control: next live run recovers the interrupted backup even when the new target fails. */
      const diagnostics: string[] = [];
      const failedNext = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: '0.299.0' },
        npmRegistry: registry.url,
        onDiagnostic: (line) => diagnostics.push(line),
      });
      expect(failedNext.status).toBe('failed');
      expect(
        diagnostics.some((line) => line.includes('recovered interrupted npm update')),
      ).toBe(true);
      expect(await readFile(path.join(fx.consumerRoot, 'package.json'), 'utf8')).toBe(
        pkgBefore,
      );
      expect(await readFile(path.join(fx.consumerRoot, 'bun.lock'), 'utf8')).toBe(
        lockBefore,
      );
      expect(
        await readFile(
          path.join(fx.consumerRoot, 'node_modules/crash-sentinel/index.js'),
          'utf8',
        ),
      ).toContain('survivedCrash = true');
      expect(
        await Bun.file(
          path.join(fx.consumerRoot, 'node_modules/partial-install/index.js'),
        ).exists(),
      ).toBe(false);
      expect(await listNpmBackupEntries(fx.consumerRoot)).toEqual([]);

      /* Positive control: crash targeting 0.298.0 restores 0.296.0 before planning so updating to 0.297.0 succeeds. */
      await simulateMidInstallCrash({
        consumerRoot: fx.consumerRoot,
        name: 'example-crash-recovery',
        targetVersion: '0.298.0',
      });
      const recoveredAndApplied = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: '0.297.0' },
        npmRegistry: registry.url,
      });
      expect(recoveredAndApplied.status).toBe('applied');
      expect(recoveredAndApplied.npmRelease?.version).toBe('0.297.0');
      expect(await listNpmBackupEntries(fx.consumerRoot)).toEqual([]);
      const finalPkg = JSON.parse(
        await readFile(path.join(fx.consumerRoot, 'package.json'), 'utf8'),
      );
      expect(finalPkg.devDependencies[DEVKIT_PACKAGE_NAME]).toBe('0.297.0');
    } finally {
      registry.close();
    }
  });

  test('restores retired origin-suite receipt, archive, and node_modules after simulated SIGKILL during migration', async () => {
    const legacyArchiveRel = '.devkit/archives/stitchdevkit-0.294.1.tgz';
    const fx = await createConsumerFixture(
      'consumer-npm-crash-migrate-',
      'example-crash-migrate',
      `file:${legacyArchiveRel}`,
    );
    const receiptText = `${JSON.stringify({ schemaVersion: 6, archive: legacyArchiveRel, packageFiles: ['package.json'], release: { version: '0.294.1' } }, null, 2)}\n`;
    await writeFile(path.join(fx.consumerRoot, '.devkit/dependencies.json'), receiptText);
    await writeNested(
      path.join(fx.consumerRoot, legacyArchiveRel),
      'legacy-archive-bytes',
    );
    await writeNested(
      path.join(fx.consumerRoot, 'node_modules/origin-sentinel/index.js'),
      'export const fromOrigin = true;\n',
    );

    const registry = await startLocalNpmRegistry(fx.registryRoot, ['0.296.0']);
    try {
      await simulateMidInstallCrash({
        consumerRoot: fx.consumerRoot,
        name: 'example-crash-migrate',
        targetVersion: '0.296.0',
        extraFiles: [
          path.join(fx.consumerRoot, '.devkit/dependencies.json'),
          path.join(fx.consumerRoot, legacyArchiveRel),
        ],
      });
      await rm(path.join(fx.consumerRoot, '.devkit/dependencies.json'), { force: true });
      await rm(path.join(fx.consumerRoot, legacyArchiveRel), { force: true });
      await rmdir(path.join(fx.consumerRoot, '.devkit/archives'));

      const failed = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: '0.299.0' },
        npmRegistry: registry.url,
      });
      expect(failed.status).toBe('failed');
      expect(await readFile(path.join(fx.consumerRoot, 'package.json'), 'utf8')).toBe(
        fx.packageText,
      );
      expect(
        await readFile(path.join(fx.consumerRoot, '.devkit/dependencies.json'), 'utf8'),
      ).toBe(receiptText);
      expect(await readFile(path.join(fx.consumerRoot, legacyArchiveRel), 'utf8')).toBe(
        'legacy-archive-bytes',
      );
      expect(
        await readFile(
          path.join(fx.consumerRoot, 'node_modules/origin-sentinel/index.js'),
          'utf8',
        ),
      ).toContain('fromOrigin = true');
      expect(await listNpmBackupEntries(fx.consumerRoot)).toEqual([]);

      const migrated = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: '0.296.0' },
        npmRegistry: registry.url,
      });
      expect(migrated.status).toBe('applied');
      expect(migrated.npmRelease?.version).toBe('0.296.0');
      expect(
        await Bun.file(path.join(fx.consumerRoot, '.devkit/dependencies.json')).exists(),
      ).toBe(false);
    } finally {
      registry.close();
    }
  });

  test('refuses unrecoverable leftover backups with named reason and exact recovery command, and sweeps inert staging dirs', async () => {
    const fx = await createConsumerFixture(
      'consumer-npm-crash-refuse-',
      'example-crash-refuse',
      '0.296.0',
    );
    const externalDir = path.join(fx.workRoot, 'external-target');
    await writeNested(path.join(externalDir, 'keep.txt'), 'do-not-touch');

    const registry = await startLocalNpmRegistry(fx.registryRoot, ['0.296.0', '0.297.0']);
    try {
      const legacyBackup = path.join(
        fx.consumerRoot,
        '.devkit',
        `${NPM_UPDATE_BACKUP_PREFIX}legacy-crash`,
      );
      await writeNested(
        path.join(legacyBackup, 'node_modules-0/saved-pkg/index.js'),
        'export const untouched = true;\n',
      );

      const assertRefused = async (expectedParts: readonly string[], check = false) => {
        const result = await runConsumerUpdate({
          ...fx.common,
          request: { root: fx.consumerRoot, version: '0.297.0', check },
          npmRegistry: registry.url,
        });
        expect(result.status).toBe('failed');
        expect(result.detail).toContain('consumer-update-npm-incomplete-backup');
        for (const part of expectedParts) expect(result.detail).toContain(part);
      };

      for (const check of [false, true]) {
        await assertRefused(
          [
            `.devkit/${NPM_UPDATE_BACKUP_PREFIX}legacy-crash`,
            `missing ${NPM_UPDATE_BACKUP_JOURNAL_FILE}`,
            'rm -rf',
            'node_modules-0',
          ],
          check,
        );
      }
      expect(
        await readFile(
          path.join(legacyBackup, 'node_modules-0/saved-pkg/index.js'),
          'utf8',
        ),
      ).toContain('untouched = true');

      const badJournals: Array<[string, string]> = [
        ['{not-valid-json', `unreadable ${NPM_UPDATE_BACKUP_JOURNAL_FILE}`],
        [
          JSON.stringify({
            schema: 'consumer-npm-update-backup/v1',
            targetVersion: '0.297.0',
            files: [{ relative: 'package.json', existed: true, backupFile: 'files/0' }],
            modules: [],
          }),
          'missing or invalid backup file',
        ],
        [
          JSON.stringify({
            schema: 'consumer-npm-update-backup/v1',
            targetVersion: '0.297.0',
            files: [{ relative: '../escape.json', existed: false, backupFile: null }],
            modules: [],
          }),
          'escapes consumer root',
        ],
      ];
      for (const [content, expectedReason] of badJournals) {
        await writeFile(path.join(legacyBackup, NPM_UPDATE_BACKUP_JOURNAL_FILE), content);
        await assertRefused([expectedReason]);
      }

      const secondBackup = path.join(
        fx.consumerRoot,
        '.devkit',
        `${NPM_UPDATE_BACKUP_PREFIX}second`,
      );
      await mkdir(secondBackup, { recursive: true });
      await assertRefused([
        'multiple leftover backups',
        `${NPM_UPDATE_BACKUP_PREFIX}legacy-crash`,
        `${NPM_UPDATE_BACKUP_PREFIX}second`,
      ]);

      await rm(legacyBackup, { recursive: true, force: true });
      await rm(secondBackup, { recursive: true, force: true });
      const symlinkBackup = path.join(
        fx.consumerRoot,
        '.devkit',
        `${NPM_UPDATE_BACKUP_PREFIX}link`,
      );
      await symlink(externalDir, symlinkBackup);
      await assertRefused(['symlink']);
      expect(await readFile(path.join(externalDir, 'keep.txt'), 'utf8')).toBe(
        'do-not-touch',
      );

      /* Positive control: removing the leftover backup and leaving inert preparing/cleanup dirs succeeds. */
      await rm(symlinkBackup, { force: true });
      for (const prefix of [NPM_UPDATE_PREPARING_PREFIX, NPM_UPDATE_CLEANUP_PREFIX]) {
        await mkdir(path.join(fx.consumerRoot, '.devkit', `${prefix}stale`), {
          recursive: true,
        });
      }
      const applied = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: '0.297.0' },
        npmRegistry: registry.url,
      });
      expect(applied.status).toBe('applied');
      expect(applied.npmRelease?.version).toBe('0.297.0');
      expect(await listNpmBackupEntries(fx.consumerRoot)).toEqual([]);
    } finally {
      registry.close();
    }
  });
});
