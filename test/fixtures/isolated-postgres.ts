import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from './run-process.ts';

/** A private Unix socket and data directory; it never reaches an installed cluster. */
export async function isolatedPostgres(root: string) {
  const environment = {
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: root,
    TMPDIR: root,
    LANG: 'C',
    LC_ALL: 'C',
  };
  const pgConfig = Bun.which('pg_config');
  if (!pgConfig) throw new Error('PostgreSQL pg_config is required');
  const bin = await requireProcess([pgConfig, '--bindir'], root, { environment });
  const data = path.join(root, 'pgdata');
  const socket = path.join(root, 'socket');
  await mkdir(socket);
  await requireProcess(
    [path.join(bin, 'initdb'), '-D', data, '-A', 'trust', '-U', 'fixture', '--no-locale'],
    root,
    { environment },
  );
  await requireProcess(
    [
      path.join(bin, 'pg_ctl'),
      '-D',
      data,
      '-l',
      path.join(root, 'postgres.log'),
      '-o',
      `-k ${socket} -h '' -F`,
      '-w',
      'start',
    ],
    root,
    {
      environment,
      leaves: 'The test owns this temporary PostgreSQL until stop in finally.',
    },
  );
  return {
    psql: path.join(bin, 'psql'),
    socket,
    environment,
    async stop() {
      await requireProcess(
        [path.join(bin, 'pg_ctl'), '-D', data, '-m', 'immediate', '-w', 'stop'],
        root,
        { environment },
      );
    },
  };
}
