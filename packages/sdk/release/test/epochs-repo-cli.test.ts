import { describe, expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  documentVocabulary,
  writtenLabel,
} from '../../quality/src/document-vocabulary.ts';
import type { EpochOpenRequest } from '../src/epochs/baseline-contract.ts';
import { ACTIVE_JOURNAL, runEpoch, stageFixtureEpoch } from './epochs-project-fixture.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
/** The fixture journals speak the ready Russian vocabulary; the slice label comes from it. */
const SLICE = writtenLabel(documentVocabulary('ru'), 'slice');

async function stage(options: { baseline?: Partial<EpochOpenRequest> | null } = {}) {
  const staged = await stageFixtureEpoch(options);
  return staged;
}

describe('epoch due', () => {
  test('is the exit code an alarm reads: 0 before the cadence runs out, 10 after, and it never asks the node', async () => {
    const { project, environment } = await stage({ baseline: null });
    const early = await runEpoch({
      project,
      environment,
      args: ['due'],
      now: new Date('2026-10-03T00:00:00Z'),
    });
    expect(early.exitCode).toBe(0);
    expect(early.stdout).toContain('not due until 2026-10-04T06:10:00.000Z');
    const late = await runEpoch({
      project,
      environment,
      args: ['due', '--json'],
      now: new Date('2026-10-05T00:00:00Z'),
    });
    expect(late.exitCode).toBe(10);
    expect(JSON.parse(late.stdout)).toMatchObject({
      due: true,
      lastSliceAt: '2026-09-29T06:10:00.000Z',
    });
    expect([...early.operations, ...late.operations]).toEqual([]);
  });

  test('a slice heading nobody can read is a format error with the canonical form, never a guess', async () => {
    const { project, environment } = await stage({ baseline: null });
    const file = path.join(project.root, 'docs/epochs', ACTIVE_JOURNAL);
    await writeFile(file, `${await Bun.file(file).text()}\n### ${SLICE} 2 — broken\n`);
    const run = await runEpoch({ project, environment, args: ['due'] });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain(`${SLICE} N`);
  });

  test('without an active journal it says so', async () => {
    const { project, environment } = await stage({ baseline: null });
    await rm(path.join(project.root, 'docs/epochs', ACTIVE_JOURNAL));
    const run = await runEpoch({ project, environment, args: ['due'] });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain('no active epoch journal');
  });

  test('unknown commands and flags are usage errors', async () => {
    const { project, environment } = await stage({ baseline: null });
    for (const args of [['frobnicate'], ['due', '--reset'], ['status', '--nope']])
      expect((await runEpoch({ project, environment, args })).exitCode).toBe(2);
  });
});

describe('epoch check', () => {
  test('passes when the journal header and the host baseline say the same', async () => {
    const { project, environment } = await stage();
    const run = await runEpoch({ project, environment, args: ['check'] });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('matches the host baseline');
  });

  test('names every field that differs and exits non-zero', async () => {
    const { project, environment } = await stage({
      baseline: { cadence: 'P7D', scope: 'logical-boundary', releaseSha: 'd'.repeat(40) },
    });
    const run = await runEpoch({ project, environment, args: ['check'] });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('mismatch cadence: journal P5D, host P7D');
    expect(run.stdout).toContain(
      'mismatch scope: journal project-logs, host logical-boundary',
    );
    expect(run.stdout).toContain('mismatch releaseSha');
    expect(run.stdout).not.toContain('mismatch epochId');
    expect(run.stdout).not.toContain('mismatch startedAt');
  });

  test('a host with no baseline is a mismatch of its own', async () => {
    const { project, environment } = await stage({ baseline: null });
    const run = await runEpoch({ project, environment, args: ['check'] });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('mismatch baseline');
  });
});

describe('epoch status', () => {
  test('shows epoch age, the serving release and its age, slices, the next slice and the days clean', async () => {
    const { project, environment } = await stage();
    const run = await runEpoch({
      project,
      environment,
      args: ['status'],
      now: new Date('2026-10-05T04:28:36Z'),
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('epoch production/2026-09-24 (project-logs)');
    expect(run.stdout).toContain('age 11d 0h');
    expect(run.stdout).toContain(
      'release ccccccc serving since 2026-10-01T00:00:00.000Z, age 4d 4h',
    );
    expect(run.stdout).toContain('slices 1, last 2026-09-29T06:10:00.000Z');
    expect(run.stdout).toContain('next slice DUE');
    expect(run.stdout).toContain('journal matches the host baseline');
    const json = await runEpoch({ project, environment, args: ['status', '--json'] });
    expect(JSON.parse(json.stdout)).toMatchObject({ slices: 1, mismatches: [] });
  });

  test('a baseline that does not match is shown, and the days clean are unknown rather than zero when no baseline exists', async () => {
    const { project, environment } = await stage({ baseline: null });
    const run = await runEpoch({ project, environment, args: ['status'] });
    expect(run.stdout).toContain('days clean unknown (no baseline on the host)');
    expect(run.stdout).toContain('DIFFER: baseline');
  });
});
