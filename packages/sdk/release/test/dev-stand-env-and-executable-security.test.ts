import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { absentPath } from '../../../../test/fixtures/temp-root.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { applyDevStand } from '../src/dev-stand/reconcile.ts';
import {
  createFakeExecutable,
  createMockHost,
  expectRefusalCode,
  makeSampleDeclaration,
} from './fixtures/dev-stand-launcher-host.ts';

describe('envFile and executable safety guards', () => {
  test('loads what the declaration gives a role after the files of the project, from one file only root reads', async () => {
    const host = await createMockHost();
    const applied = async (environment: Record<string, string>) => {
      const result = await applyDevStand({
        declaration: defineDevStand({
          id: 'own-env',
          envFile: '.env',
          roles: [
            {
              id: 'api',
              command: { executable: 'bun' },
              environment,
              memoryPause: { mode: 'pausable', reason: 'dev' },
            },
          ],
        }),
        repoRoot: host.repoRoot,
        driver: host.driver,
        user: 'devuser',
      });
      const [unit] = result.units;
      if (unit === undefined) throw new Error('no unit was applied');
      const lines = (await readFile(unit.path, 'utf8')).split('\n');
      return {
        action: unit.action,
        files: lines.flatMap((line) =>
          line.startsWith('EnvironmentFile=') ? [line.slice(16)] : [],
        ),
        unit: lines.join('\n'),
      };
    };

    const first = await applied({ PORT: '4310', NOTE: 'say "100%" \\ $HOME' });
    expect(first.files).toHaveLength(2);
    expect(first.files[0]).toBe(`-${path.join(host.repoRoot, '.env')}`);
    const own = first.files[1] ?? '';
    expect(await readFile(own, 'utf8')).toBe(
      'NOTE="say \\"100%\\" \\\\ $HOME"\nPORT="4310"\n',
    );
    expect((await stat(own)).mode & 0o777).toBe(0o600);
    expect(first.unit).not.toContain('4310');

    expect((await applied({ PORT: '4310', NOTE: 'say "100%" \\ $HOME' })).action).toBe(
      'unchanged',
    );
    const second = await applied({ PORT: '4311' });
    expect(second.action).toBe('updated');
    expect(second.files[1]).not.toBe(own);
    const kept = (await readdir(path.dirname(own))).filter((name) =>
      name.endsWith('.environment'),
    );
    expect(kept).toEqual([path.basename(second.files[1] ?? '')]);
  });

  test('guards envFile against symlinks, parent escape, and unreadable root-only 0600 secrets', async () => {
    const declaration = makeSampleDeclaration();

    // Symlinked .env refused
    const symlinkHost = await createMockHost();
    const outsideSecret = path.join(symlinkHost.root, 'outside-secret');
    await writeFile(outsideSecret, 'TOKEN=secret\n');
    await symlink(outsideSecret, path.join(symlinkHost.repoRoot, '.env'));
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: symlinkHost.repoRoot,
          driver: symlinkHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );

    // Symlinked parent directory escaping repoRoot refused
    const escapeHost = await createMockHost();
    const outsideDir = path.join(escapeHost.root, 'outside-dir');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, '.env.local'), 'SECRET=outside\n');
    const escapedApps = path.join(escapeHost.repoRoot, 'escaped');
    await symlink(outsideDir, escapedApps);
    const escapedDecl = defineDevStand({
      id: 'escaped-env',
      envFile: 'escaped/.env.local',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: escapedDecl,
          repoRoot: escapeHost.repoRoot,
          driver: escapeHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );

    // Absent sub/.env where sub is a symlink pointing outside repoRoot must be refused
    const absentEscapeHost = await createMockHost();
    const emptyOutsideDir = path.join(absentEscapeHost.root, 'empty-outside');
    await mkdir(emptyOutsideDir, { recursive: true });
    await symlink(emptyOutsideDir, path.join(absentEscapeHost.repoRoot, 'sub'));
    const absentEscapedDecl = defineDevStand({
      id: 'absent-escaped-env',
      envFile: 'sub/.env',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: absentEscapedDecl,
          repoRoot: absentEscapeHost.repoRoot,
          driver: absentEscapeHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );

    const nestedAbsentEscapedDecl = defineDevStand({
      id: 'nested-absent-escaped-env',
      envFile: 'sub/deep/.env',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: nestedAbsentEscapedDecl,
          repoRoot: absentEscapeHost.repoRoot,
          driver: absentEscapeHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );

    await symlink(
      absentPath(absentEscapeHost.root, 'dangling-outside'),
      path.join(absentEscapeHost.repoRoot, 'dangling'),
    );
    const danglingEnvDecl = defineDevStand({
      id: 'dangling-env',
      envFile: 'dangling/.env',
      roles: [
        {
          id: 'api',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: danglingEnvDecl,
          repoRoot: absentEscapeHost.repoRoot,
          driver: absentEscapeHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );

    // Root-owned 0600 .env refused for non-root target user (uid=1000)
    const rootSecretHost = await createMockHost();
    const envPath = path.join(rootSecretHost.repoRoot, '.env');
    await writeFile(envPath, 'SECRET=top\n');
    await chmod(envPath, 0o600);
    if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
      await expectRefusalCode(
        () =>
          applyDevStand({
            declaration,
            repoRoot: rootSecretHost.repoRoot,
            driver: rootSecretHost.driver,
            user: 'devuser',
          }),
        'dev-stand-env-file-unsafe',
      );
    }

    // Readable 0644 .env succeeds
    await chmod(envPath, 0o644);
    const applied = await applyDevStand({
      declaration,
      repoRoot: rootSecretHost.repoRoot,
      driver: rootSecretHost.driver,
      user: 'devuser',
    });
    expect(applied.units.every((u) => u.action === 'created')).toBe(true);
  });

  test('guards executable against symlinks to shell, non-executable mode, and /root/... paths for non-root users', async () => {
    const host = await createMockHost();
    const fakeShellLink = path.join(host.root, 'bin', 'runner-link');
    await symlink('/bin/sh', fakeShellLink);

    const shellDecl = defineDevStand({
      id: 'shell-link-app',
      roles: [
        {
          id: 'api',
          command: { executable: fakeShellLink },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: shellDecl,
          repoRoot: host.repoRoot,
          driver: host.driver,
          user: 'devuser',
        }),
      'dev-stand-executable-unsafe',
    );

    const rootOnlyDecl = defineDevStand({
      id: 'root-bin-app',
      roles: [
        {
          id: 'api',
          command: { executable: '/root/.bun/bin/bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: rootOnlyDecl,
          repoRoot: host.repoRoot,
          driver: host.driver,
          user: 'devuser',
        }),
      'dev-stand-executable-unsafe',
    );

    const nonExec = path.join(host.root, 'bin', 'not-exec');
    await writeFile(nonExec, 'data');
    await chmod(nonExec, 0o644);
    const nonExecDecl = defineDevStand({
      id: 'non-exec-app',
      roles: [
        {
          id: 'api',
          command: { executable: nonExec },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: nonExecDecl,
          repoRoot: host.repoRoot,
          driver: host.driver,
          user: 'devuser',
        }),
      'dev-stand-executable-unsafe',
    );

    // Executable inside a 0700 private directory cannot be traversed by a distinct non-root user
    const privateBinDir = path.join(host.root, 'private-bin');
    const hiddenExec = await createFakeExecutable(privateBinDir, 'my-bun');
    await chmod(privateBinDir, 0o700);
    const hiddenDecl = defineDevStand({
      id: 'hidden-bin-app',
      roles: [
        {
          id: 'api',
          command: { executable: hiddenExec },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    try {
      await expectRefusalCode(
        () =>
          applyDevStand({
            declaration: hiddenDecl,
            repoRoot: host.repoRoot,
            driver: host.driver,
            user: 'otheruser',
          }),
        'dev-stand-executable-unsafe',
      );
    } finally {
      await chmod(privateBinDir, 0o755);
    }

    // Nonexistent parent directory (--bun-path /opt/missing/bun as non-root) wraps ENOENT cleanly
    const missingParentRefusal = await expectRefusalCode(
      () =>
        applyDevStand({
          declaration: makeSampleDeclaration(),
          repoRoot: host.repoRoot,
          driver: host.driver,
          user: 'devuser',
          bunPath: '/opt/missing/bun',
        }),
      'dev-stand-executable-unsafe',
    );
    expect(missingParentRefusal.message).toContain('/opt/missing');
  });
});
