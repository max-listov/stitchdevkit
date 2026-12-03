import { describe, expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  documentVocabulary,
  writtenLabel,
} from '../../quality/src/document-vocabulary.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import type { EpochBaseline, EpochOpenRequest } from '../src/epochs/baseline-contract.ts';
import { activeBaselineFile, readActiveBaseline } from '../src/epochs/baseline-store.ts';
import {
  activeJournalOf,
  compareJournalToBaseline,
  loadEpochJournals,
} from '../src/epochs/journals.ts';
import { identity } from './epochs-host-fixture.ts';
import {
  callNodeEpoch,
  inProcessTransport,
  stagedNodeEnvironment,
} from './epochs-node-fixture.ts';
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

  test('does not read or report foreign metrics when the host baseline already disagrees with the journal', async () => {
    const { project, environment } = await stage({
      baseline: { epochId: 'production/2026-10-05', cadence: 'P7D' },
    });
    const run = await runEpoch({
      project,
      environment,
      args: ['status', '--json'],
      now: new Date('2026-10-05T04:28:36Z'),
    });
    expect(run.exitCode).toBe(0);
    expect(run.operations).not.toContain('window');
    expect(JSON.parse(run.stdout)).toMatchObject({
      daysClean: null,
      daysCleanUnknown: 'host baseline does not match the journal',
      gaps: [],
      mismatches: expect.arrayContaining([
        expect.objectContaining({
          field: 'epochId',
          journal: 'production/2026-09-24',
          host: 'production/2026-10-05',
        }),
        expect.objectContaining({ field: 'cadence', journal: 'P5D', host: 'P7D' }),
      ]),
    });
  });

  test('hides foreign metrics when the host baseline rotates between baseline-read and window', async () => {
    const { node, project, environment } = await stage();
    const baseTransport = inProcessTransport(environment);
    const rotatedStart = new Date('2026-10-05T01:00:00Z');
    const run = await runEpoch({
      project,
      environment,
      args: ['status', '--json'],
      now: new Date('2026-10-05T04:28:36Z'),
      transport: async (request) => {
        if (request.op === 'window') {
          await callNodeEpoch(stagedNodeEnvironment(node, { now: () => rotatedStart }), {
            op: 'baseline-write',
            request: {
              epochId: 'production/2026-10-05',
              subject: identity,
              releaseSha: node.subject.releaseSha,
              cadence: 'P5D',
              scope: 'project-logs',
            },
          });
        }
        return baseTransport(request);
      },
    });
    expect(run.exitCode).toBe(0);
    expect(run.operations).toEqual(['subject', 'baseline-read', 'window']);
    const status = JSON.parse(run.stdout);
    expect(status.daysClean).toBeNull();
    expect(status.daysCleanUnknown).toContain('changed before the window was read');
    expect(status.gaps).toEqual([]);
    expect(status.mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'epochId',
          journal: 'production/2026-09-24',
          host: 'production/2026-10-05',
        }),
        expect.objectContaining({ field: 'startedAt' }),
      ]),
    );
  });
});

describe('baseline placement identity verification', () => {
  const NOW = new Date('2026-10-05T04:28:36Z');

  test('check, context and status refuse active.json for a foreign deploymentId, projectId or environment, and pass for matching placement', async () => {
    const { node, project, environment } = await stage();
    const probeMarker = path.join(project.root, 'probe-ran.marker');
    await writeFile(
      path.join(project.root, 'epoch-probe.ts'),
      `await Bun.write(${JSON.stringify(probeMarker)}, 'ran'); console.log(JSON.stringify({ metrics: [{ name: 'foreign', value: 1, unit: 'count' }] }));`,
    );
    const file = activeBaselineFile(node.runtimeRoot);
    const original = await readActiveBaseline(node.runtimeRoot);
    if (!original) throw new Error('expected staged baseline');
    const cases: readonly ReleaseObservationIdentity[] = [
      { ...identity, deploymentId: 'other-placement' },
      { ...identity, projectId: 'other-app' },
      { ...identity, environment: 'staging' },
    ];
    for (const foreign of cases) {
      await writeFile(file, `${JSON.stringify({ ...original, subject: foreign })}\n`);
      const found = `${foreign.projectId}/${foreign.deploymentId}/${foreign.environment}`;
      const expected = `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
      for (const command of ['check', 'context', 'status']) {
        const run = await runEpoch({
          project,
          environment,
          args: [command],
          now: NOW,
          epochs: { probe: 'epoch-probe.ts' },
        });
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toContain('epoch-baseline-identity-mismatch');
        expect(run.stderr).toContain(found);
        expect(run.stderr).toContain(expected);
        expect(run.stdout).toBe('');
        expect(run.operations).not.toContain('window');
        expect(run.stderr).not.toContain('no baseline on the host');
        expect(run.stderr).not.toContain('no active epoch');
      }
    }
    expect(await Bun.file(probeMarker).exists()).toBe(false);

    /* Positive control: matching placement identity preserves normal answers for all three commands. */
    await writeFile(file, `${JSON.stringify(original)}\n`);
    const checkOk = await runEpoch({ project, environment, args: ['check'], now: NOW });
    expect(checkOk.exitCode).toBe(0);
    expect(checkOk.stdout).toContain('matches the host baseline');

    const statusOk = await runEpoch({ project, environment, args: ['status'], now: NOW });
    expect(statusOk.exitCode).toBe(0);
    expect(statusOk.stdout).toContain('journal matches the host baseline');

    const contextOk = await runEpoch({
      project,
      environment,
      args: ['context'],
      now: NOW,
      epochs: { probe: 'epoch-probe.ts' },
    });
    expect(contextOk.exitCode).toBe(0);
    expect(contextOk.stdout).toContain('# Epoch context: production/2026-09-24');
    expect(await Bun.file(probeMarker).exists()).toBe(true);
  });

  test('context and status refuse when baseline placement identity swaps between baseline-read and window', async () => {
    const { node, project, environment } = await stage();
    const file = activeBaselineFile(node.runtimeRoot);
    const original = await readActiveBaseline(node.runtimeRoot);
    if (!original) throw new Error('expected staged baseline');
    const foreign: ReleaseObservationIdentity = {
      ...identity,
      deploymentId: 'other-placement',
    };
    const baseTransport = inProcessTransport(environment);
    for (const command of ['context', 'status']) {
      await writeFile(file, `${JSON.stringify(original)}\n`);
      const run = await runEpoch({
        project,
        environment,
        args: [command, '--json'],
        now: NOW,
        transport: async (request) => {
          if (request.op === 'window') {
            await writeFile(
              file,
              `${JSON.stringify({ ...original, subject: foreign })}\n`,
            );
          }
          return baseTransport(request);
        },
      });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain('epoch-baseline-identity-mismatch');
      expect(run.stderr).toContain('sample-app/other-placement/production');
      expect(run.stderr).toContain('sample-app/primary/production');
      expect(run.stdout).toBe('');
    }
  });

  test('client and compareJournalToBaseline also reject a foreign baseline returned by a transport', async () => {
    const { node, project, environment } = await stage();
    const original = await readActiveBaseline(node.runtimeRoot);
    if (!original) throw new Error('expected staged baseline');
    const foreignBaseline: EpochBaseline = {
      ...original,
      subject: { ...identity, deploymentId: 'other-placement' },
    };
    const journal = activeJournalOf(await loadEpochJournals(project.root));
    expect(compareJournalToBaseline(journal, original, identity)).toEqual([]);
    expect(compareJournalToBaseline(journal, foreignBaseline, identity)).toEqual([
      {
        field: 'subject',
        journal: 'sample-app/primary/production',
        host: 'sample-app/other-placement/production',
      },
    ]);

    const baseTransport = inProcessTransport(environment);
    for (const command of ['check', 'context', 'status']) {
      const run = await runEpoch({
        project,
        environment,
        args: [command, '--json'],
        now: NOW,
        transport: async (request) => {
          const response = await baseTransport(request);
          if (response.schema === 'node-epoch-baseline/v1')
            return { ...response, baseline: foreignBaseline };
          if (response.schema === 'node-epoch-window/v1')
            return { ...response, baseline: foreignBaseline };
          return response;
        },
      });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain('epoch-baseline-identity-mismatch');
      expect(run.stderr).toContain('sample-app/other-placement/production');
      expect(run.stdout).toBe('');
    }
  });
});
