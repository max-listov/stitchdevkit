import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createPrismaMigrationAdapter,
  PrismaMigrationAdapterInputSchema,
} from '../src/adapters/prisma-migrations.ts';

const tempRoot = temporaryRoots();

interface WorkspaceFixtureOptions {
  readonly binLocation: 'root' | 'workspace' | 'both' | 'none';
  readonly workspaceDir?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

async function installFakePrismaBin(binDir: string, recordDir: string): Promise<void> {
  await mkdir(binDir, { recursive: true });
  const script = [
    '#!/bin/sh',
    `record_dir=${JSON.stringify(recordDir)}`,
    'pwd -P > "$record_dir/pwd.txt"',
    'printf "%s\\n" "$@" > "$record_dir/args.txt"',
    'printf "%s" "$DATABASE_URL" > "$record_dir/database-url.txt"',
    '[ -f "$record_dir/stdout.txt" ] && cat "$record_dir/stdout.txt"',
    '[ -f "$record_dir/stderr.txt" ] && cat "$record_dir/stderr.txt" >&2',
    'exit "$(cat "$record_dir/exit-code.txt")"',
    '',
  ].join('\n');
  await writeFile(path.join(binDir, 'prisma'), script, { mode: 0o700 });
}

async function createWorkspacePrismaFixture(options: WorkspaceFixtureOptions): Promise<{
  readonly root: string;
  readonly recordDir: string;
  readonly readRecorded: () => Promise<{
    readonly cwd: string;
    readonly args: string[];
    readonly databaseUrl: string;
  }>;
}> {
  const root = await tempRoot('prisma-workspace-');
  const workspaceDir = options.workspaceDir ?? 'packages/db';
  const recordDir = path.join(root, '.fake-prisma-record');
  await mkdir(recordDir, { recursive: true });
  await writeFile(path.join(recordDir, 'exit-code.txt'), String(options.exitCode ?? 0));
  await writeFile(
    path.join(recordDir, 'stdout.txt'),
    options.stdout ?? 'Database schema is up to date!\n',
  );
  if (options.stderr !== undefined) {
    await writeFile(path.join(recordDir, 'stderr.txt'), options.stderr);
  }
  if (options.binLocation === 'root' || options.binLocation === 'both') {
    await installFakePrismaBin(path.join(root, 'node_modules', '.bin'), recordDir);
  }
  if (options.binLocation === 'workspace' || options.binLocation === 'both') {
    await installFakePrismaBin(
      path.join(root, workspaceDir, 'node_modules', '.bin'),
      recordDir,
    );
  }
  for (const [relativePath, content] of Object.entries(options.files ?? {})) {
    const absolutePath = path.join(root, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content);
  }
  return {
    root,
    recordDir,
    async readRecorded() {
      const cwd = (await readFile(path.join(recordDir, 'pwd.txt'), 'utf8')).trim();
      const args = (await readFile(path.join(recordDir, 'args.txt'), 'utf8'))
        .trim()
        .split('\n');
      const databaseUrl = await readFile(
        path.join(recordDir, 'database-url.txt'),
        'utf8',
      );
      return { cwd, args, databaseUrl };
    },
  };
}

describe('createPrismaMigrationAdapter Prisma 7 and Bun workspace support', () => {
  test('honors explicit cwd and config with workspace-local prisma binary and root-relative migrationsRoot', async () => {
    const fixture = await createWorkspacePrismaFixture({
      binLocation: 'workspace',
      files: {
        'packages/db/package.json': '{"name":"@example/db"}\n',
        'packages/db/schema.prisma': 'datasource db { provider = "postgresql" }\n',
        'packages/db/prisma.prod.config.ts': 'export default {};\n',
        'packages/db/migrations/20261207120000_drop_old/migration.sql':
          'DROP TABLE "Legacy";\n',
      },
      exitCode: 1,
      stdout:
        'Following migrations have not yet been applied:\n20261207120000_drop_old\n',
    });

    const adapter = createPrismaMigrationAdapter({
      schema: 'packages/db/schema.prisma',
      cwd: 'packages/db',
      config: 'packages/db/prisma.prod.config.ts',
      databaseUrlEnv: 'APP_DB_URL',
    });
    expect(adapter.safetyPolicy().migrationsRoot).toBe('packages/db/migrations');

    const status = await adapter.inspect({
      releaseRoot: fixture.root,
      environment: { APP_DB_URL: 'postgresql://127.0.0.1:5432/workspace_app' },
    });
    expect(status.ready).toBe(false);
    expect(status.pending).toEqual(['20261207120000_drop_old']);

    const recorded = await fixture.readRecorded();
    expect(recorded.cwd).toBe(await realpath(path.join(fixture.root, 'packages/db')));
    expect(recorded.args).toEqual([
      'migrate',
      'status',
      '--config',
      'prisma.prod.config.ts',
      '--schema',
      'schema.prisma',
    ]);
    expect(recorded.databaseUrl).toBe('postgresql://127.0.0.1:5432/workspace_app');

    await expect(
      adapter.assertSafe({ releaseRoot: fixture.root, environment: {} }, status),
    ).rejects.toThrow('requires a maintenance verdict: detected DROP TABLE');
  });

  test('auto-discovers workspace cwd from local prisma binary alone, from Prisma 7 config variants, and skips regular .config files without ENOTDIR', async () => {
    const localBinOnlyFixture = await createWorkspacePrismaFixture({
      binLocation: 'workspace',
      files: {
        'packages/db/schema.prisma': 'datasource db { provider = "postgresql" }\n',
      },
    });
    const localOnlyAdapter = createPrismaMigrationAdapter({
      schema: 'packages/db/schema.prisma',
    });
    const localOnlyStatus = await localOnlyAdapter.inspect({
      releaseRoot: localBinOnlyFixture.root,
      environment: { DATABASE_URL: 'postgresql://127.0.0.1:5432/local_bin_only' },
    });
    expect(localOnlyStatus.ready).toBe(true);
    expect(await localBinOnlyFixture.readRecorded()).toMatchObject({
      cwd: await realpath(path.join(localBinOnlyFixture.root, 'packages/db')),
      args: ['migrate', 'status', '--schema', 'schema.prisma'],
    });

    const regularDotConfigFixture = await createWorkspacePrismaFixture({
      binLocation: 'root',
      files: {
        'packages/db/.config': 'not a directory\n',
        'packages/db/schema.prisma': 'datasource db { provider = "postgresql" }\n',
        'packages/db/prisma.config.ts': 'export default {};\n',
      },
    });
    await expect(
      createPrismaMigrationAdapter({
        schema: 'packages/db/schema.prisma',
      }).inspect({ releaseRoot: regularDotConfigFixture.root, environment: {} }),
    ).resolves.toMatchObject({ ready: true });
    expect(await regularDotConfigFixture.readRecorded()).toMatchObject({
      cwd: await realpath(path.join(regularDotConfigFixture.root, 'packages/db')),
      args: ['migrate', 'status', '--schema', 'schema.prisma'],
    });

    for (const configFile of [
      'packages/db/prisma.config.ts',
      'packages/db/prisma7.config.ts',
      'packages/db/.config/prisma.ts',
      'packages/db/prisma.config/index.ts',
    ]) {
      const hoistedFixture = await createWorkspacePrismaFixture({
        binLocation: 'root',
        files: {
          'packages/db/prisma/schema.prisma':
            'datasource db { provider = "postgresql" }\n',
          [configFile]: 'export default {};\n',
        },
      });
      const adapter = createPrismaMigrationAdapter({
        schema: 'packages/db/prisma/schema.prisma',
      });
      expect(adapter.safetyPolicy().migrationsRoot).toBe('packages/db/prisma/migrations');
      const status = await adapter.inspect({
        releaseRoot: hoistedFixture.root,
        environment: {},
      });
      expect(status.ready).toBe(true);
      expect(await hoistedFixture.readRecorded()).toMatchObject({
        cwd: await realpath(path.join(hoistedFixture.root, 'packages/db')),
        args: ['migrate', 'status', '--schema', 'prisma/schema.prisma'],
      });
    }
  });

  test('resolves explicit config with hoisted prisma via workspace package.json while keeping single-package layouts at release root', async () => {
    const workspaceFixture = await createWorkspacePrismaFixture({
      binLocation: 'root',
      files: {
        'packages/db/package.json': '{"name":"@example/db"}\n',
        'packages/db/prisma/schema.prisma': 'datasource db { provider = "postgresql" }\n',
        'packages/db/.config/prisma.ts': 'export default {};\n',
      },
    });
    const wsAdapter = createPrismaMigrationAdapter({
      schema: 'packages/db/prisma/schema.prisma',
      config: 'packages/db/.config/prisma.ts',
    });
    await expect(
      wsAdapter.inspect({ releaseRoot: workspaceFixture.root, environment: {} }),
    ).resolves.toMatchObject({ ready: true });
    expect(await workspaceFixture.readRecorded()).toMatchObject({
      cwd: await realpath(path.join(workspaceFixture.root, 'packages/db')),
      args: [
        'migrate',
        'status',
        '--config',
        '.config/prisma.ts',
        '--schema',
        'prisma/schema.prisma',
      ],
    });

    const singleRootFixture = await createWorkspacePrismaFixture({
      binLocation: 'root',
      files: {
        'prisma/schema.prisma': 'datasource db { provider = "postgresql" }\n',
        'prisma.config.ts': 'export default {};\n',
      },
    });
    const singleAdapter = createPrismaMigrationAdapter({
      schema: 'prisma/schema.prisma',
    });
    await expect(
      singleAdapter.inspect({ releaseRoot: singleRootFixture.root, environment: {} }),
    ).resolves.toMatchObject({ ready: true });
    expect(await singleRootFixture.readRecorded()).toMatchObject({
      cwd: await realpath(singleRootFixture.root),
      args: ['migrate', 'status', '--schema', 'prisma/schema.prisma'],
    });

    const customConfigSingleFixture = await createWorkspacePrismaFixture({
      binLocation: 'root',
      files: {
        'prisma/schema.prisma': 'datasource db { provider = "postgresql" }\n',
        'config/prisma.prod.config.ts': 'export default {};\n',
      },
    });
    const customConfigAdapter = createPrismaMigrationAdapter({
      schema: 'prisma/schema.prisma',
      config: 'config/prisma.prod.config.ts',
    });
    await expect(
      customConfigAdapter.inspect({
        releaseRoot: customConfigSingleFixture.root,
        environment: {},
      }),
    ).resolves.toMatchObject({ ready: true });
    expect(await customConfigSingleFixture.readRecorded()).toMatchObject({
      cwd: await realpath(customConfigSingleFixture.root),
      args: [
        'migrate',
        'status',
        '--config',
        'config/prisma.prod.config.ts',
        '--schema',
        'prisma/schema.prisma',
      ],
    });
  });

  test('explicit cwd "." pins execution to release root and disables workspace auto-discovery', async () => {
    const withRootBin = await createWorkspacePrismaFixture({
      binLocation: 'both',
      files: {
        'packages/db/schema.prisma': 'datasource db { provider = "postgresql" }\n',
        'packages/db/prisma.config.ts': 'export default {};\n',
      },
    });
    const rootPinnedAdapter = createPrismaMigrationAdapter({
      schema: 'packages/db/schema.prisma',
      cwd: '.',
    });
    await expect(
      rootPinnedAdapter.inspect({ releaseRoot: withRootBin.root, environment: {} }),
    ).resolves.toMatchObject({ ready: true });
    expect(await withRootBin.readRecorded()).toMatchObject({
      cwd: await realpath(withRootBin.root),
      args: ['migrate', 'status', '--schema', 'packages/db/schema.prisma'],
    });

    const workspaceOnlyBin = await createWorkspacePrismaFixture({
      binLocation: 'workspace',
      files: {
        'packages/db/schema.prisma': 'datasource db { provider = "postgresql" }\n',
        'packages/db/prisma.config.ts': 'export default {};\n',
      },
    });
    await expect(
      rootPinnedAdapter.inspect({
        releaseRoot: workspaceOnlyBin.root,
        environment: {},
      }),
    ).rejects.toThrow(/Could not find an existing 'prisma' binary|--no-install/);
  });

  test('rejects invalid cwd/config declarations and symlink escapes outside releaseRoot', async () => {
    for (const bad of [
      '',
      '../db',
      '/abs/db',
      'packages/db/',
      './packages/db',
      'packages\\db',
      'packages//db',
      ' packages/db ',
    ]) {
      expect(() =>
        createPrismaMigrationAdapter({ schema: 'packages/db/schema.prisma', cwd: bad }),
      ).toThrow();
      expect(() =>
        createPrismaMigrationAdapter({
          schema: 'packages/db/schema.prisma',
          config: bad,
        }),
      ).toThrow();
    }
    expect(
      PrismaMigrationAdapterInputSchema.safeParse({
        schema: 'packages/db/schema.prisma',
        config: '.',
      }).success,
    ).toBe(false);
    expect(() =>
      createPrismaMigrationAdapter({
        schema: 'packages/db/schema.prisma',
        cwd: 'packages/db/schema.prisma',
      }),
    ).toThrow('cwd must name a directory rather than the schema path itself');
    expect(() =>
      createPrismaMigrationAdapter({
        schema: 'packages/db/schema.prisma',
        cwd: 'packages/db/prisma.config.ts',
        config: 'packages/db/prisma.config.ts',
      }),
    ).toThrow('cwd must name a directory rather than the config file itself');
    expect(() =>
      createPrismaMigrationAdapter({
        schema: 'packages/db/schema.prisma',
        config: 'packages/db/schema.prisma',
      }),
    ).toThrow('config must name a Prisma config file rather than the schema path');
    expect(() =>
      createPrismaMigrationAdapter({
        schema: 'packages/db/schema.prisma',
        config: 'packages/db',
        cwd: 'packages/db/nested',
      }),
    ).toThrow('cwd cannot be nested under the Prisma config file path');
    expect(() =>
      createPrismaMigrationAdapter({
        schema: 'packages/db/prisma.config.ts/schema.prisma',
        config: 'packages/db/prisma.config.ts',
      }),
    ).toThrow('schema cannot be nested under the Prisma config file path');

    const outsideRoot = await tempRoot('prisma-outside-');
    await writeFile(path.join(outsideRoot, 'evil.config.ts'), 'export default {};\n');
    await writeFile(path.join(outsideRoot, 'evil.prisma'), 'datasource db {}\n');
    await writeFile(path.join(outsideRoot, 'evil-prisma'), '#!/bin/sh\nexit 0\n', {
      mode: 0o700,
    });
    const linkInside = async (root: string, target: string, relativeLink: string) => {
      const fullLink = path.join(root, relativeLink);
      await mkdir(path.dirname(fullLink), { recursive: true });
      await symlink(target, fullLink);
    };
    const expectRefused = (
      root: string,
      input: Parameters<typeof createPrismaMigrationAdapter>[0],
      pattern: string,
    ) =>
      expect(
        createPrismaMigrationAdapter(input).inspect({
          releaseRoot: root,
          environment: {},
        }),
      ).rejects.toThrow(pattern);

    const wsSchema = 'packages/db/schema.prisma';
    const wsFiles = { [wsSchema]: 'datasource db { provider = "postgresql" }\n' };

    const wsBinEscaped = await createWorkspacePrismaFixture({
      binLocation: 'workspace',
      files: wsFiles,
    });
    await linkInside(
      wsBinEscaped.root,
      path.join(outsideRoot, 'evil.config.ts'),
      'packages/db/prisma.config.ts',
    );
    await expectRefused(wsBinEscaped.root, { schema: wsSchema }, 'escapes release root');
    await expectRefused(
      wsBinEscaped.root,
      { schema: wsSchema, cwd: 'packages/db' },
      'escapes release root',
    );

    const rootEscaped = await createWorkspacePrismaFixture({
      binLocation: 'root',
      files: { 'prisma/schema.prisma': 'datasource db { provider = "postgresql" }\n' },
    });
    await linkInside(
      rootEscaped.root,
      path.join(outsideRoot, 'evil.config.ts'),
      'prisma.config.ts',
    );
    await expectRefused(
      rootEscaped.root,
      { schema: 'prisma/schema.prisma' },
      'escapes release root',
    );
    await expectRefused(
      rootEscaped.root,
      { schema: 'prisma/schema.prisma', cwd: '.' },
      'escapes release root',
    );

    const precedenceFixture = await createWorkspacePrismaFixture({
      binLocation: 'root',
      files: { ...wsFiles, 'packages/db/.config/prisma.ts': 'export default {};\n' },
    });
    await linkInside(
      precedenceFixture.root,
      path.join(outsideRoot, 'evil.config.ts'),
      'packages/db/prisma.config/index.ts',
    );
    await expectRefused(
      precedenceFixture.root,
      { schema: wsSchema },
      'escapes release root',
    );

    const escapedBin = await createWorkspacePrismaFixture({
      binLocation: 'none',
      files: wsFiles,
    });
    await linkInside(
      escapedBin.root,
      path.join(outsideRoot, 'evil-prisma'),
      'packages/db/node_modules/.bin/prisma',
    );
    await expectRefused(escapedBin.root, { schema: wsSchema }, 'escapes release root');

    const escapedSchema = await createWorkspacePrismaFixture({ binLocation: 'root' });
    await linkInside(escapedSchema.root, path.join(outsideRoot, 'evil.prisma'), wsSchema);
    await expectRefused(escapedSchema.root, { schema: wsSchema }, 'escapes release root');

    const escapedAncestor = await createWorkspacePrismaFixture({ binLocation: 'root' });
    await linkInside(escapedAncestor.root, outsideRoot, 'packages/db');
    await expectRefused(
      escapedAncestor.root,
      { schema: wsSchema, cwd: '.', config: 'packages/db/missing.config.ts' },
      'escapes release root',
    );

    const brokenAutoConfig = await createWorkspacePrismaFixture({
      binLocation: 'workspace',
      files: wsFiles,
    });
    await linkInside(
      brokenAutoConfig.root,
      path.join(outsideRoot, 'missing.config.ts'),
      'packages/db/prisma.config.ts',
    );
    await expectRefused(brokenAutoConfig.root, { schema: wsSchema }, 'broken symlink');
  });
});
