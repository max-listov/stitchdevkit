import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  codeOf,
  dumpingStandIn,
  SHA,
  setupPostgresMaintenance,
  URL_WITH_SECRET,
} from './postgres-stand-in.ts';

const OLDER = '1'.repeat(40);
const PREDECESSOR = '2'.repeat(40);
const OTHER_DATABASE_URL = URL_WITH_SECRET.replace('/product?', '/elsewhere?');

/** A maintenance whose stand-in pg_dump took a published backup of each named release. */
async function withBackups(shas: readonly string[]) {
  const { maintenance, context } = await setupPostgresMaintenance(dumpingStandIn().run);
  for (const sha of shas) await maintenance.backup({ ...context, sha });
  const directory = path.join(context.stateRoot, 'backups');
  const files = async () => (await readdir(directory)).sort();
  return { maintenance, context, directory, files };
}

const published = (sha: string) => [`${sha}.dump`, `${sha}.dump.json`];

describe('the retention of PostgreSQL maintenance backups', () => {
  test('keeps the current release and its predecessor and removes the older backup with its record', async () => {
    const { maintenance, context, files } = await withBackups([OLDER, PREDECESSOR, SHA]);
    // Control: all three backups are published before the pass.
    expect(await files()).toEqual(
      [...published(OLDER), ...published(PREDECESSOR), ...published(SHA)].sort(),
    );
    const report = await maintenance.retainBackups(context, {
      keep: [SHA, PREDECESSOR],
    });
    expect(report).toEqual({ removed: [OLDER], failures: [] });
    expect(await files()).toEqual([...published(PREDECESSOR), ...published(SHA)].sort());
    // A second pass finds nothing more to remove.
    expect(
      await maintenance.retainBackups(context, { keep: [SHA, PREDECESSOR] }),
    ).toEqual({ removed: [], failures: [] });
  });

  test('a dump a window is still writing, or never published, stays', async () => {
    const { maintenance, context, directory, files } = await withBackups([SHA]);
    const open = '3'.repeat(40);
    const unpublished = '4'.repeat(40);
    await writeFile(path.join(directory, `${open}.dump.partial`), 'PGDMP half');
    await writeFile(path.join(directory, `${unpublished}.dump`), 'PGDMP renamed');
    const before = await files();
    expect(await maintenance.retainBackups(context, { keep: [SHA] })).toEqual({
      removed: [],
      failures: [],
    });
    expect(await files()).toEqual(before);
  });

  test('a published backup the keep list names stays even when it is not the newest', async () => {
    const open = '3'.repeat(40);
    const { maintenance, context, files } = await withBackups([OLDER, open, SHA]);
    expect(await maintenance.retainBackups(context, { keep: [SHA, open] })).toEqual({
      removed: [OLDER],
      failures: [],
    });
    expect(await files()).toEqual([...published(open), ...published(SHA)].sort());
  });

  test('files this adapter does not write, and backups of another database, are never touched', async () => {
    const { maintenance, context, directory, files } = await withBackups([SHA]);
    const foreign = [
      'notes.txt',
      `${OLDER}.dump.sha256`,
      `${OLDER.toUpperCase().replace(/1/g, 'A')}.dump`,
      `${OLDER}.dump.json.bak`,
      'short.dump.json',
      `${OLDER}.sql`,
    ];
    for (const name of foreign) await writeFile(path.join(directory, name), 'kept');
    await mkdir(path.join(directory, 'daily'));
    // A backup of another database in the same directory, published by the same adapter.
    await maintenance.backup({
      ...context,
      sha: PREDECESSOR,
      environment: { DATABASE_URL: OTHER_DATABASE_URL },
    });
    const before = await files();
    expect(before).toContain(`${PREDECESSOR}.dump.json`);
    expect(await maintenance.retainBackups(context, { keep: [SHA] })).toEqual({
      removed: [],
      failures: [],
    });
    expect(await files()).toEqual(before);
  });

  test('a backup that cannot be removed is a failure in the report, and the pass goes on', async () => {
    const { maintenance, context, directory, files } = await withBackups([
      OLDER,
      PREDECESSOR,
      SHA,
    ]);
    // A directory where the dump was: the unlink fails whoever runs it, root included.
    const stuck = path.join(directory, `${OLDER}.dump`);
    await rm(stuck);
    await mkdir(path.join(stuck, 'held'), { recursive: true });
    const report = await maintenance.retainBackups(context, { keep: [SHA] });
    expect(report.removed).toEqual([PREDECESSOR]);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.sha).toBe(OLDER);
    expect(report.failures[0]?.reason).toMatch(/directory|EISDIR|ERR_FS_EISDIR/i);
    // The record stays with it, so the next pass finds the backup again.
    expect(await files()).toEqual([...published(OLDER), ...published(SHA)].sort());
  });

  test('a keep list without the release it runs for is refused, and nothing is removed', async () => {
    const { maintenance, context, files } = await withBackups([OLDER, SHA]);
    const before = await files();
    expect(
      await codeOf(maintenance.retainBackups(context, { keep: [PREDECESSOR] })),
    ).toBe('postgres-backup-retention-invalid');
    expect(await files()).toEqual(before);
  });

  test('a maintenance without a backupDirectory keeps its backups itself and is refused', async () => {
    const { maintenance, context } = await setupPostgresMaintenance(undefined, {
      backupDirectory: undefined,
      retainedDump: async () => '/var/backups/own.dump',
    });
    expect(await codeOf(maintenance.retainBackups(context, { keep: [SHA] }))).toBe(
      'postgres-declaration-invalid',
    );
  });
});
