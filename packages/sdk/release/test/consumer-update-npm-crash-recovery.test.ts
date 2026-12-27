import { describe, expect, test } from 'bun:test';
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
import { DEVKIT_PACKAGE_NAME } from '../../src/package-identity.ts';
import { releaseAfterMinimum } from '../../test/fixtures/suite-fixture.ts';
import { createNpmUpdateBackup } from '../src/consumer-update/npm-update-backup.ts';
import {
  NPM_UPDATE_BACKUP_JOURNAL_FILE,
  NPM_UPDATE_BACKUP_PREFIX,
  NPM_UPDATE_CLEANUP_PREFIX,
  NPM_UPDATE_PREPARING_PREFIX,
} from '../src/consumer-update/npm-update-backup-inspect.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import type { HostAppsProfile } from '../src/host-apps/profile.ts';
import { startLocalNpmRegistry } from './fixtures/npm-release-registry.ts';

const tempRoot = temporaryRoots();

const writeNested = async (file: string, content: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};

function manifestJson(name: string, spec: string): string {
  return `${JSON.stringify({ name, private: true, devDependencies: { [DEVKIT_PACKAGE_NAME]: spec } }, null, 2)}\n`;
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
    mode: 'systemd',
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
      releaseAfterMinimum(1),
    );
    const registry = await startLocalNpmRegistry(
      fx.registryRoot,
      [releaseAfterMinimum(1), releaseAfterMinimum(2)],
      {
        unlisted: [releaseAfterMinimum(4)],
      },
    );
    try {
      const initial = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: releaseAfterMinimum(1) },
        readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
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
        targetVersion: releaseAfterMinimum(2),
      });
      await writeFile(path.join(fx.consumerRoot, 'bun.lock'), 'corrupted-mid-install\n');
      await writeNested(
        path.join(fx.consumerRoot, 'node_modules/partial-install/index.js'),
        'export const partial = true;\n',
      );

      /* Negative control: --check refuses with named reason and recovery command without modifying disk. */
      const preview = await runConsumerUpdate({
        ...fx.common,
        request: {
          root: fx.consumerRoot,
          check: true,
          version: releaseAfterMinimum(2),
        },
        readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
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
        request: { root: fx.consumerRoot, version: releaseAfterMinimum(4) },
        readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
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

      /* Positive control: a crash on the way to a later release restores the earlier one before planning, so the next update succeeds. */
      await simulateMidInstallCrash({
        consumerRoot: fx.consumerRoot,
        name: 'example-crash-recovery',
        targetVersion: releaseAfterMinimum(3),
      });
      const recoveredAndApplied = await runConsumerUpdate({
        ...fx.common,
        request: { root: fx.consumerRoot, version: releaseAfterMinimum(2) },
        readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
        npmRegistry: registry.url,
      });
      expect(recoveredAndApplied.status).toBe('applied');
      expect(recoveredAndApplied.npmRelease?.version).toBe(releaseAfterMinimum(2));
      expect(await listNpmBackupEntries(fx.consumerRoot)).toEqual([]);
      const finalPkg = JSON.parse(
        await readFile(path.join(fx.consumerRoot, 'package.json'), 'utf8'),
      );
      expect(finalPkg.devDependencies[DEVKIT_PACKAGE_NAME]).toBe(releaseAfterMinimum(2));
    } finally {
      registry.close();
    }
  });

  test('restores retired origin-suite receipt, archive, and node_modules after simulated SIGKILL during migration', async () => {
    const legacyArchiveRel = `.devkit/archives/stitchdevkit-${releaseAfterMinimum(0, 1)}.tgz`;
    const fx = await createConsumerFixture(
      'consumer-npm-crash-migrate-',
      'example-crash-migrate',
      `file:${legacyArchiveRel}`,
    );
    const receiptText = `${JSON.stringify({ schemaVersion: 6, archive: legacyArchiveRel, packageFiles: ['package.json'], release: { version: releaseAfterMinimum(0, 1) } }, null, 2)}\n`;
    await writeFile(path.join(fx.consumerRoot, '.devkit/dependencies.json'), receiptText);
    await writeNested(
      path.join(fx.consumerRoot, legacyArchiveRel),
      'legacy-archive-bytes',
    );
    await writeNested(
      path.join(fx.consumerRoot, 'node_modules/origin-sentinel/index.js'),
      'export const fromOrigin = true;\n',
    );

    const registry = await startLocalNpmRegistry(
      fx.registryRoot,
      [releaseAfterMinimum(1)],
      {
        unlisted: [releaseAfterMinimum(4)],
      },
    );
    try {
      await simulateMidInstallCrash({
        consumerRoot: fx.consumerRoot,
        name: 'example-crash-migrate',
        targetVersion: releaseAfterMinimum(1),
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
        request: { root: fx.consumerRoot, version: releaseAfterMinimum(4) },
        readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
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
        request: { root: fx.consumerRoot, version: releaseAfterMinimum(1) },
        readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
        npmRegistry: registry.url,
      });
      expect(migrated.status).toBe('applied');
      expect(migrated.npmRelease?.version).toBe(releaseAfterMinimum(1));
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
      releaseAfterMinimum(1),
    );
    const externalDir = path.join(fx.workRoot, 'external-target');
    await writeNested(path.join(externalDir, 'keep.txt'), 'do-not-touch');

    const registry = await startLocalNpmRegistry(
      fx.registryRoot,
      [releaseAfterMinimum(1), releaseAfterMinimum(2)],
      {
        unlisted: [releaseAfterMinimum(4)],
      },
    );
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
          request: { root: fx.consumerRoot, version: releaseAfterMinimum(2), check },
          readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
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
            targetVersion: releaseAfterMinimum(2),
            files: [{ relative: 'package.json', existed: true, backupFile: 'files/0' }],
            modules: [],
          }),
          'missing or invalid backup file',
        ],
        [
          JSON.stringify({
            schema: 'consumer-npm-update-backup/v1',
            targetVersion: releaseAfterMinimum(2),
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
        request: { root: fx.consumerRoot, version: releaseAfterMinimum(2) },
        readGithubHead: registry.githubHead(releaseAfterMinimum(1)),
        npmRegistry: registry.url,
      });
      expect(applied.status).toBe('applied');
      expect(applied.npmRelease?.version).toBe(releaseAfterMinimum(2));
      expect(await listNpmBackupEntries(fx.consumerRoot)).toEqual([]);
    } finally {
      registry.close();
    }
  });
});
