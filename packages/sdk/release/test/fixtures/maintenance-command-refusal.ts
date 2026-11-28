import { expect } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256, GitShaSchema } from 'stitchdevkit';
import { git } from '../../../../../test/fixtures/git.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../../test/fixtures/run-process.ts';
import { maintenanceNativeFixture } from '../maintenance-native-fixture.ts';
import { MaintenanceFixtureStateSchema } from './maintenance-verification-config.ts';

export function maintenanceCommandRefusalFixture() {
  const { fixture, invoke, result } = maintenanceNativeFixture();
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const state = async (f: Fixture) =>
    MaintenanceFixtureStateSchema.parse(
      JSON.parse(await readFile(f.config.stateFile, 'utf8')),
    );

  async function revise(f: Fixture, revision: string) {
    await writeFile(path.join(f.publisherRoot, 'next.txt'), revision);
    await git(f.publisherRoot, 'add', 'next.txt');
    await git(f.publisherRoot, 'commit', '-m', revision);
    const sha = GitShaSchema.parse(await git(f.publisherRoot, 'rev-parse', 'HEAD'));
    await git(f.publisherRoot, 'push', 'origin', 'main');
    await git(f.repositoryRoot, 'fetch', f.publisherRoot, 'main:main');
    return { ...f, sha, config: { ...f.config, sha } };
  }

  async function refusedCommand(
    fault: 'command-refusal' | 'partial-mutation' = 'command-refusal',
  ) {
    const original = await fixture();
    const databaseBefore = await readFile(original.config.databaseFile, 'utf8');
    await writeFile(
      original.config.stateFile,
      JSON.stringify({ ...(await state(original)), migrations: 1 }),
    );
    await writeFile(
      original.config.databaseFile,
      JSON.stringify({ ...JSON.parse(databaseBefore), schema: 'new' }),
    );
    const first = await invoke(original);
    if (first.code !== 0) throw new Error(first.stderr);
    const predecessor = await state(original);
    const f = await revise(original, 'candidate whose migration command refuses');
    await writeFile(
      f.config.stateFile,
      JSON.stringify({ ...predecessor, migrations: 0 }),
    );
    await writeFile(f.config.databaseFile, databaseBefore);
    await writeFile(f.configFile, JSON.stringify({ ...f.config, fault }));
    const failed = await invoke(f);
    if (failed.code !== 1 || !failed.stderr.includes('migration command'))
      throw new Error(`Expected migration command refusal: ${failed.stderr}`);
    const failure = await result(f);
    expect(failure.maintenance.status).toBe('manual-required');
    expect(failure.maintenance.mutationStartedAt).not.toBeNull();
    expect(failure.attempt.database.migrationsApplied).toBeFalse();
    expect(failure.state.migrations).toBe(0);
    const root = path.join(f.runtimeRoot, 'state/runtime');
    const archive = path.join(
      root,
      'attempts',
      `${f.sha}-${failure.attempt.attemptId}.json`,
    );
    const maintenance = path.join(root, 'database-maintenance', `${f.sha}.json`);
    const rehearsal = path.join(root, 'rehearsals', `${f.sha}.json`);
    const metadata = path.join(f.runtimeRoot, 'releases', f.sha, '.release.json');
    const sources = [archive, maintenance, rehearsal, metadata];
    const hashes = await Promise.all(sources.map((file) => fileSha256(file)));
    const child = spawnUnderTest(
      [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      {
        stdout: 'ignore',
        stderr: 'ignore',
      },
    );
    const startedAt = Date.now();
    const snapshots = Object.fromEntries(
      Object.entries(predecessor.snapshots).map(([name, snapshot]) => [
        name,
        {
          ...snapshot,
          pid: child.pid,
          restartCount: snapshot.restartCount + 1,
          startedAt,
          startTime: {
            status: 'known',
            value: startedAt,
            domain: 'unix-epoch',
            unit: 'milliseconds',
          },
        },
      ]),
    );
    await writeFile(
      f.config.stateFile,
      JSON.stringify({ ...(await state(f)), snapshots }),
    );
    await writeFile(f.configFile, JSON.stringify({ ...f.config, fault: 'none' }));
    return {
      ...f,
      failure,
      archive,
      maintenance,
      rehearsal,
      metadata,
      sources,
      hashes,
      servingSha: original.sha,
      child,
      async recover(
        dryRun = false,
        attemptId = failure.attempt.attemptId,
        servingSha = original.sha,
      ) {
        return invoke(f, 'recover-database-maintenance', [
          '--sha',
          f.sha,
          '--attempt',
          attemptId,
          '--serving-sha',
          servingSha,
          ...(dryRun ? ['--dry-run'] : []),
        ]);
      },
      async assertSourcesUnchanged() {
        expect(await Promise.all(sources.map((file) => fileSha256(file)))).toEqual(
          hashes,
        );
      },
      async close() {
        await stopProcessGroup(child);
        await child.exited;
      },
    };
  }

  return { invoke, result, revise, state, refusedCommand };
}
