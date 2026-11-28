import { describe, expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readActiveBaseline } from '../src/epochs/baseline-store.ts';
import { ACTIVE_JOURNAL, runEpoch, stageFixtureEpoch } from './epochs-project-fixture.ts';

const NOW = new Date('2026-10-05T04:28:36Z');

/** A node with no baseline and a checkout whose active journal is the anonymised copy of a real one. */
async function stage() {
  const staged = await stageFixtureEpoch({ baseline: null });
  const journals = path.join(staged.project.root, 'docs/epochs');
  return {
    ...staged,
    journals,
    hostBaseline: () => readActiveBaseline(staged.node.runtimeRoot),
  };
}

describe('epoch open --adopt', () => {
  test('records the active journal as the host baseline, field for field, and writes no journal', async () => {
    const { project, environment, hostBaseline, journals } = await stage();
    const before = await readdir(journals);
    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--adopt'],
      now: NOW,
    });
    expect(run.stderr).toBe('');
    expect(run.exitCode).toBe(0);
    expect(run.operations).toEqual(['subject', 'baseline-write']);
    expect(run.stdout).toContain('adopted production/2026-09-24 (project-logs)');
    expect(await hostBaseline()).toMatchObject({
      epochId: 'production/2026-09-24',
      startedAt: '2026-09-24T04:28:36.000Z',
      releaseSha: '8bf393685ee96d16ce8955982b0506b50276debc',
      auditNotBefore: '2026-09-26T04:28:36.000Z',
      cadence: 'P5D',
      scope: 'project-logs',
    });
    expect(await readdir(journals)).toEqual(before);
    const check = await runEpoch({ project, environment, args: ['check'], now: NOW });
    expect(check.exitCode).toBe(0);
  });

  test('is idempotent over every field, and a journal edited since is refused by field name', async () => {
    const { project, environment, hostBaseline, journals } = await stage();
    await runEpoch({ project, environment, args: ['open', '--adopt'], now: NOW });
    const recorded = await hostBaseline();
    const again = await runEpoch({
      project,
      environment,
      args: ['open', '--adopt'],
      now: new Date(NOW.getTime() + 86_400_000),
    });
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain('unchanged production/2026-09-24');
    expect(await hostBaseline()).toEqual(recorded);

    const file = path.join(journals, ACTIVE_JOURNAL);
    await writeFile(
      file,
      (await readFile(file, 'utf8')).replace('cadence: P5D', 'cadence: P7D'),
    );
    const edited = await runEpoch({
      project,
      environment,
      args: ['open', '--adopt'],
      now: NOW,
    });
    expect(edited.exitCode).toBe(1);
    expect(edited.stderr).toContain('already open with other cadence');
    expect(await hostBaseline()).toEqual(recorded);
  });

  test('an abbreviated release id that is not the serving release is refused, the serving release completes its own', async () => {
    const { project, environment, node, journals } = await stage();
    const file = path.join(journals, ACTIVE_JOURNAL);
    const text = await readFile(file, 'utf8');
    await writeFile(
      file,
      text.replace('8bf393685ee96d16ce8955982b0506b50276debc', '8bf3936'),
    );
    const refused = await runEpoch({
      project,
      environment,
      args: ['open', '--adopt'],
      now: NOW,
    });
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain('write the full 40-character commit id');
    await writeFile(
      file,
      text.replace(
        '8bf393685ee96d16ce8955982b0506b50276debc',
        node.subject.releaseSha.slice(0, 7),
      ),
    );
    const adopted = await runEpoch({
      project,
      environment,
      args: ['open', '--adopt'],
      now: NOW,
    });
    expect(adopted.exitCode).toBe(0);
    expect((await readActiveBaseline(node.runtimeRoot))?.releaseSha).toBe(
      node.subject.releaseSha,
    );
  });

  test('does not combine with the flags of a new epoch', async () => {
    const { project, environment } = await stage();
    for (const flag of [
      ['--reset'],
      ['--cadence', 'P3D'],
      ['--confirm', 'a'.repeat(64)],
    ]) {
      const run = await runEpoch({
        project,
        environment,
        args: ['open', '--adopt', ...flag],
        now: NOW,
      });
      expect(run.exitCode).toBe(2);
      expect(run.operations).toEqual([]);
    }
  });
});
