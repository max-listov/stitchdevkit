import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { prismaDoctorChecks } from '../src/doctor-prisma-check.ts';
import { PRISMA_FINGERPRINT_FILENAME } from '../src/prisma/sync-plan.ts';

const tempRoot = temporaryRoots();

async function initGitRepo(root: string): Promise<void> {
  await git(root, 'init', '--quiet');
  await git(root, 'config', 'user.email', 'test@example.com');
  await git(root, 'config', 'user.name', 'Test User');
}

describe('devkit doctor Prisma hygiene checks', () => {
  test('returns no checks for repositories without Prisma schemas', async () => {
    const root = await tempRoot('doctor-no-prisma-');
    await initGitRepo(root);
    await writeFile(path.join(root, 'package.json'), '{"name":"plain"}\n', 'utf8');
    expect(await prismaDoctorChecks(root)).toEqual([]);
  });

  test('passes when Prisma output is gitignored and no fingerprint is tracked', async () => {
    const root = await tempRoot('doctor-prisma-clean-');
    await initGitRepo(root);
    await mkdir(path.join(root, 'packages/db'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'clean-app', workspaces: ['packages/*'] }),
      'utf8',
    );
    await writeFile(path.join(root, '.gitignore'), 'packages/db/src/generated\n', 'utf8');
    await writeFile(
      path.join(root, 'packages/db/schema.prisma'),
      'generator client {\n  provider = "prisma-client"\n  output = "./src/generated"\n}\n',
      'utf8',
    );
    await git(root, 'add', '.gitignore', 'package.json', 'packages/db/schema.prisma');
    await git(root, 'commit', '--quiet', '-m', 'init');

    const checks = await prismaDoctorChecks(root);
    expect(checks).toHaveLength(1);
    expect(checks[0]?.id).toBe('prisma-hygiene');
    expect(checks[0]?.status).toBe('passed');
  });

  test('catches tracked prisma-client.schema.sha256 and unignored output directories', async () => {
    const root = await tempRoot('doctor-prisma-dirty-');
    await initGitRepo(root);
    await mkdir(path.join(root, 'packages/db/src/generated'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'dirty-app', workspaces: ['packages/*'] }),
      'utf8',
    );
    await writeFile(
      path.join(root, 'packages/db/schema.prisma'),
      'generator client {\n  provider = "prisma-client"\n  output = "./src/generated"\n}\n',
      'utf8',
    );
    await writeFile(
      path.join(root, 'packages/db/prisma-client.schema.sha256'),
      '0123456789abcdef\n',
      'utf8',
    );
    await writeFile(
      path.join(root, 'packages/db/src/generated', PRISMA_FINGERPRINT_FILENAME),
      '{}\n',
      'utf8',
    );
    await git(
      root,
      'add',
      'package.json',
      'packages/db/schema.prisma',
      'packages/db/prisma-client.schema.sha256',
      `packages/db/src/generated/${PRISMA_FINGERPRINT_FILENAME}`,
    );
    await git(root, 'commit', '--quiet', '-m', 'init');

    const checks = await prismaDoctorChecks(root);
    const ids = checks.map((check) => check.id);
    expect(ids).toContain('prisma-output-ignored');
    expect(ids).toContain('prisma-fingerprint-untracked');
    expect(
      checks.some((check) => check.detail.includes('prisma-client.schema.sha256')),
    ).toBe(true);
    expect(
      checks.some((check) => check.detail.includes(PRISMA_FINGERPRINT_FILENAME)),
    ).toBe(true);
  });

  test('flags output directory missing from .gitignore even when no generated files are tracked yet', async () => {
    const root = await tempRoot('doctor-prisma-unignored-');
    await initGitRepo(root);
    await mkdir(path.join(root, 'prisma'), { recursive: true });
    await writeFile(
      path.join(root, 'prisma/schema.prisma'),
      'generator client {\n  provider = "prisma-client"\n  output = "./generated"\n}\n',
      'utf8',
    );
    await git(root, 'add', 'prisma/schema.prisma');
    await git(root, 'commit', '--quiet', '-m', 'init');

    const checks = await prismaDoctorChecks(root);
    expect(checks).toHaveLength(1);
    expect(checks[0]?.id).toBe('prisma-output-ignored');
    expect(checks[0]?.status).toBe('failed');
    expect(checks[0]?.detail).toContain('prisma/generated');
  });

  test('passes when a previously tracked fingerprint has been removed in the working tree', async () => {
    const root = await tempRoot('doctor-prisma-removed-');
    await initGitRepo(root);
    await mkdir(path.join(root, 'packages/db'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'cleanup-app', workspaces: ['packages/*'] }),
      'utf8',
    );
    await writeFile(path.join(root, '.gitignore'), 'packages/db/src/generated\n', 'utf8');
    await writeFile(
      path.join(root, 'packages/db/schema.prisma'),
      'generator client {\n  provider = "prisma-client"\n  output = "./src/generated"\n}\n',
      'utf8',
    );
    const fingerprintFile = path.join(root, 'packages/db/prisma-client.schema.sha256');
    await writeFile(fingerprintFile, '0123456789abcdef\n', 'utf8');
    await git(
      root,
      'add',
      '.gitignore',
      'package.json',
      'packages/db/schema.prisma',
      'packages/db/prisma-client.schema.sha256',
    );
    await git(root, 'commit', '--quiet', '-m', 'init');

    const beforeRemoval = await prismaDoctorChecks(root);
    expect(
      beforeRemoval.some((check) => check.id === 'prisma-fingerprint-untracked'),
    ).toBe(true);

    await rm(fingerprintFile);
    const afterRemoval = await prismaDoctorChecks(root);
    expect(afterRemoval).toHaveLength(1);
    expect(afterRemoval[0]?.id).toBe('prisma-hygiene');
    expect(afterRemoval[0]?.status).toBe('passed');
  });
});
