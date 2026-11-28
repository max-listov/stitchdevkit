import { expect } from 'bun:test';
import path from 'node:path';
import { isolatedPostgres } from './fixtures/isolated-postgres.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { packedFixtureConsumer } from './fixtures/packed-fixture-consumer.ts';
import { requireProcess, runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

const postgresTest = testRequiring(
  missingFrom(
    needs.command('pg_config'),
    process.getuid?.() === 0 ? 'an unprivileged account for PostgreSQL initdb' : null,
  ),
);

postgresTest(
  'packed maintenance entry executes consumer guards against isolated PostgreSQL',
  async () => {
    const root = await temp.shortRoot('maintenance-pg-');
    const consumer = await packedFixtureConsumer({
      root,
      name: 'maintenance-consumer',
      fixtures: ['portable-project.ts', 'maintenance-conformance-consumer.ts'],
    });
    const manifest = await Bun.file(
      path.join(consumer, 'node_modules/stitchdevkit/package.json'),
    ).json();
    expect(manifest.exports['./release/artifacts']).toEqual({
      types: './types/release/src/release-artifacts.d.ts',
      default: './release/src/release-artifacts.js',
    });
    const postgres = await isolatedPostgres(root);
    try {
      const probe: [string, ...string[]] = [
        postgres.psql,
        '-X',
        '-h',
        postgres.socket,
        '-U',
        'fixture',
        '-d',
        'postgres',
        '-c',
        'SELECT 1',
      ];
      const hostaddr = await runProcess(probe, consumer, {
        environment: {
          ...postgres.environment,
          PGHOSTADDR: '127.0.0.1',
          PGPORT: '1',
          PGCONNECT_TIMEOUT: '1',
        },
      });
      expect(hostaddr.exitCode).not.toBe(0);
      expect(hostaddr.stderr).toContain('127.0.0.1');
      const service = await runProcess(probe, consumer, {
        environment: { ...postgres.environment, PGSERVICE: 'absent-conformance-service' },
      });
      expect(service.exitCode).not.toBe(0);
      expect(service.stderr).toContain('absent-conformance-service');
      const result = await requireProcess(
        [
          process.execPath,
          'maintenance-conformance-consumer.ts',
          root,
          postgres.psql,
          postgres.socket,
        ],
        consumer,
        { environment: postgres.environment },
      );
      expect(result).toContain('reachable destructive SQL controls passed');
    } finally {
      await postgres.stop();
    }
  },
  120000,
);
