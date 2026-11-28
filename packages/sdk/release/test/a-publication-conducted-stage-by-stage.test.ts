import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type ConductedPublication,
  type ConductedStage,
  type ConductedTransition,
  commandPublicationJournal,
  conductedStagesFrom,
  conductPublication,
  type PublicationConductorJournal,
  publicationObserveArgv,
} from '../src/publication/conductor.ts';
import { runPublicationObserve } from '../src/publication/observe-cli.ts';
import { readPublicationRuns } from '../src/publication/runs-read.ts';

const SHA = 'c'.repeat(40);
const RUN = '70000000-0000-4000-8000-000000000007';
const tempRoot = temporaryRoots();

async function root(): Promise<string> {
  const value = await tempRoot('devkit-publication-conductor-');
  return value;
}

function publication(
  stages: readonly string[],
  overrides: Partial<ConductedPublication> = {},
): ConductedPublication {
  return {
    identity: {
      projectId: 'example-project',
      registry: 'github',
      packageName: 'example-package',
    },
    id: RUN,
    version: '1.2.3',
    sha: SHA,
    tag: 'v1.2.3',
    stages,
    ciUrl: null,
    releaseUrl: null,
    ...overrides,
  };
}

/** A journal that records what it was asked to write and always accepts. */
function recording(): {
  journal: PublicationConductorJournal;
  written: ConductedTransition[];
  evidence: { ci: string | null; release: string | null }[];
} {
  const written: ConductedTransition[] = [];
  const evidence: { ci: string | null; release: string | null }[] = [];
  return {
    written,
    evidence,
    journal: async (run, transition) => {
      written.push(transition);
      evidence.push({ ci: run.ciUrl, release: run.releaseUrl });
      return null;
    },
  };
}

function stage(name: string, run: () => Promise<void> = async () => {}): ConductedStage {
  return { name, run };
}

describe('a publication conducted stage by stage', () => {
  test('every stage says running as it begins', async () => {
    const { journal, written } = recording();
    const lines: string[] = [];
    const outcome = await conductPublication({
      publication: publication(['gate', 'tag', 'publish']),
      stages: [stage('gate'), stage('tag'), stage('publish')],
      journal,
      report: (line) => lines.push(line),
      clock: () => 0,
    });
    expect(outcome.state).toBe('verified');
    expect(
      written.filter((entry) => entry.state === 'running').map((e) => e.stage),
    ).toEqual(['gate', 'tag', 'publish']);
    expect(lines).toContain('gate running');
  });

  test('exactly one verified, and it sits on the last stage', async () => {
    const { journal, written } = recording();
    await conductPublication({
      publication: publication(['gate', 'tag', 'publish']),
      stages: [stage('gate'), stage('tag'), stage('publish')],
      journal,
      report: () => {},
      clock: () => 0,
    });
    const verified = written.filter((entry) => entry.state === 'verified');
    expect(verified).toHaveLength(1);
    expect(verified[0]?.stage).toBe('publish');
    /* A completed stage is shown by the next one starting, never by its own state. */
    expect(written.map((entry) => `${entry.stage}:${entry.state}`)).toEqual([
      'gate:running',
      'tag:running',
      'publish:running',
      'publish:verified',
    ]);
  });

  test('a failed stage stops the run, and nothing is written after it', async () => {
    const { journal, written } = recording();
    const lines: string[] = [];
    const reached: string[] = [];
    const outcome = await conductPublication({
      publication: publication(['gate', 'tag', 'publish']),
      stages: [
        stage('gate', async () => {
          reached.push('gate');
        }),
        stage('tag', async () => {
          throw new Error('tag already points elsewhere');
        }),
        stage('publish', async () => {
          reached.push('publish');
        }),
      ],
      journal,
      report: (line) => lines.push(line),
      clock: () => 0,
    });
    expect(outcome.state).toBe('failed');
    expect(outcome.failedStage).toBe('tag');
    expect(reached).toEqual(['gate']);
    expect(written.map((entry) => `${entry.stage}:${entry.state}`)).toEqual([
      'gate:running',
      'tag:running',
      'tag:failed',
    ]);
    expect(lines.at(-1)).toContain('tag already points elsewhere');
  });

  test('evidence learned mid-run rides every transition after it', async () => {
    const { journal, evidence } = recording();
    const run = publication(['gate', 'publish', 'attest']);
    await conductPublication({
      publication: run,
      stages: [
        stage('gate'),
        stage('publish', async () => {
          run.ciUrl = 'https://example.invalid/runs/1';
          run.releaseUrl = 'https://example.invalid/releases/v1.2.3';
        }),
        stage('attest'),
      ],
      journal,
      report: () => {},
      clock: () => 0,
    });
    const known = {
      ci: 'https://example.invalid/runs/1',
      release: 'https://example.invalid/releases/v1.2.3',
    };
    /*
     * Four transitions: three `running` and the one `verified`. The first two are
     * written before the stage that learns the evidence, the last two after — so
     * the finished run points at the release, which is the whole reason a ledger
     * carries evidence at all.
     */
    expect(evidence).toEqual([
      { ci: null, release: null },
      { ci: null, release: null },
      known,
      known,
    ]);
  });

  test('a journal that refuses does not stop the release, and is counted and printed', async () => {
    const lines: string[] = [];
    const ran: string[] = [];
    const outcome = await conductPublication({
      publication: publication(['gate', 'publish']),
      stages: [
        stage('gate', async () => {
          ran.push('gate');
        }),
        stage('publish', async () => {
          ran.push('publish');
        }),
      ],
      journal: async (_run, transition) =>
        transition.stage === 'gate' ? 'exit 1: ledger root unwritable' : null,
      report: (line) => lines.push(line),
      clock: () => 0,
    });
    expect(outcome.state).toBe('verified');
    expect(ran).toEqual(['gate', 'publish']);
    expect(outcome.journalFailures).toBe(1);
    expect(lines).toContain(
      'journal did not record gate running: exit 1: ledger root unwritable',
    );
  });

  test('a resumed run declares only the stages it will run', async () => {
    const all = [stage('gate'), stage('tag'), stage('publish')];
    const remaining = conductedStagesFrom(all, 'tag');
    expect(remaining.map((entry) => entry.name)).toEqual(['tag', 'publish']);
    const { journal, written } = recording();
    await conductPublication({
      publication: publication(remaining.map((entry) => entry.name)),
      stages: remaining,
      journal,
      report: () => {},
      clock: () => 0,
    });
    expect(written.map((entry) => `${entry.stage}:${entry.state}`)).toEqual([
      'tag:running',
      'publish:running',
      'publish:verified',
    ]);
  });

  test('resuming at a stage the run does not have is refused by name', () => {
    expect(() => conductedStagesFrom([stage('gate'), stage('publish')], 'tag')).toThrow(
      'unknown stage tag; stages are gate, publish',
    );
  });

  test('a declaration that does not match the stages is refused before anything runs', async () => {
    const ran: string[] = [];
    await expect(
      conductPublication({
        publication: publication(['gate', 'publish']),
        stages: [
          stage('gate', async () => {
            ran.push('gate');
          }),
        ],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow('a publication declares exactly the stages it runs');
    expect(ran).toEqual([]);
  });

  test('an identity the ledger would refuse is refused before anything runs', async () => {
    const ran: string[] = [];
    await expect(
      conductPublication({
        publication: publication(['gate'], {
          identity: { projectId: 'example', registry: 'GitHub', packageName: 'example' },
        }),
        stages: [
          stage('gate', async () => {
            ran.push('gate');
          }),
        ],
        journal: async () => null,
        report: () => {},
      }),
    ).rejects.toThrow();
    expect(ran).toEqual([]);
  });
});

describe('the arguments one transition is written with', () => {
  test('evidence flags appear only once they are known', () => {
    const run = publication(['gate', 'publish']);
    const transition: ConductedTransition = {
      stage: 'gate',
      state: 'running',
      durationMs: null,
    };
    const before = publicationObserveArgv(run, transition);
    expect(before).not.toContain('--ci-url');
    expect(before).not.toContain('--release-url');
    expect(before).not.toContain('--duration-ms');
    run.ciUrl = 'https://example.invalid/runs/1';
    run.releaseUrl = 'https://example.invalid/releases/v1.2.3';
    const after = publicationObserveArgv(
      run,
      { stage: 'publish', state: 'verified', durationMs: 1234.6 },
      'observe',
    );
    expect(after[0]).toBe('observe');
    expect(after).toEqual(
      expect.arrayContaining([
        '--ci-url',
        'https://example.invalid/runs/1',
        '--release-url',
        'https://example.invalid/releases/v1.2.3',
        '--duration-ms',
        '1235',
        '--tag',
        'v1.2.3',
        '--stages',
        'gate,publish',
      ]),
    );
  });

  test('a project that cuts no tag passes no tag', () => {
    const argv = publicationObserveArgv(publication(['gate'], { tag: null }), {
      stage: 'gate',
      state: 'running',
      durationMs: null,
    });
    expect(argv).not.toContain('--tag');
  });
});

describe('the journal command', () => {
  test('one retry fills a transient gap, and the second answer is the one used', async () => {
    const calls: string[][] = [];
    const journal = commandPublicationJournal({
      spawn: async (argv) => {
        calls.push([...argv]);
        return calls.length === 1
          ? { exitCode: 1, stderr: 'ledger busy' }
          : { exitCode: 0, stderr: '' };
      },
    });
    expect(
      await journal(publication(['gate']), {
        stage: 'gate',
        state: 'running',
        durationMs: null,
      }),
    ).toBeNull();
    expect(calls).toHaveLength(2);
  });

  test('a writer that keeps refusing is reported with its own words', async () => {
    const journal = commandPublicationJournal({
      command: 'observe',
      spawn: async () => ({ exitCode: 3, stderr: '  publication root unwritable\n' }),
    });
    expect(
      await journal(publication(['gate']), {
        stage: 'gate',
        state: 'running',
        durationMs: null,
      }),
    ).toBe('exit 3: publication root unwritable');
  });

  test('a writer killed by the timeout is reported as killed, not as success', async () => {
    const journal = commandPublicationJournal({
      spawn: async () => ({ exitCode: null, stderr: '' }),
    });
    expect(
      await journal(publication(['gate']), {
        stage: 'gate',
        state: 'running',
        durationMs: null,
      }),
    ).toBe('exit killed: ');
  });
});

describe('a conducted run as the ledger reads it back', () => {
  test('the ledger folds the run to verified on the last stage, with its evidence', async () => {
    const ledger = await root();
    const run = publication(['gate', 'publish', 'attest']);
    /*
     * The writes are collected and replayed rather than spawned: what is under
     * test is the arguments and the rules, and the real writer is the same entry
     * point. Replayed in order because the ledger is one append-only cursor, and
     * a run whose transitions arrive out of order is a different subject.
     */
    const argvs: string[][] = [];
    const outcome = await conductPublication({
      publication: run,
      stages: [
        stage('gate'),
        stage('publish', async () => {
          run.ciUrl = 'https://example.invalid/runs/1';
          run.releaseUrl = 'https://example.invalid/releases/v1.2.3';
        }),
        stage('attest'),
      ],
      journal: async (current, transition) => {
        argvs.push(publicationObserveArgv(current, transition));
        return null;
      },
      report: () => {},
      clock: () => 0,
    });
    expect(outcome.state).toBe('verified');
    for (const argv of argvs)
      expect(
        await runPublicationObserve({
          args: ['--root', ledger, ...argv.slice(1)],
          write: () => {},
        }),
      ).toBe(0);
    const page = await readPublicationRuns({ root: ledger, limit: 10 });
    if (page.status !== 'ok') throw new Error(`ledger page unreadable: ${page.status}`);
    expect(page.runs).toHaveLength(1);
    const recorded = page.runs[0];
    expect(recorded?.state).toBe('verified');
    expect(recorded?.stage).toBe('attest');
    expect(recorded?.plannedStages).toEqual(['gate', 'publish', 'attest']);
    expect(recorded?.evidence.ci).toBe('https://example.invalid/runs/1');
    expect(recorded?.evidence.release).toBe('https://example.invalid/releases/v1.2.3');
  });

  test('a failed stage reaches the ledger with its cause, and a stuck run closes as superseded', async () => {
    const ledger = await root();
    const run = publication(['gate', 'publish']);
    const argvs: string[][] = [];
    await conductPublication({
      publication: run,
      stages: [
        stage('gate', async () => {
          throw new Error('bun test exited 1: 3 tests failed');
        }),
        stage('publish'),
      ],
      journal: async (current, transition) => {
        argvs.push(publicationObserveArgv(current, transition));
        return null;
      },
      report: () => {},
      clock: () => 0,
    });
    for (const argv of argvs)
      expect(
        await runPublicationObserve({
          args: ['--root', ledger, ...argv.slice(1)],
          write: () => {},
        }),
      ).toBe(0);
    const failed = await readPublicationRuns({ root: ledger, limit: 10 });
    if (failed.status !== 'ok')
      throw new Error(`ledger page unreadable: ${failed.status}`);
    expect(failed.runs[0]?.state).toBe('failed');
    expect(JSON.stringify(failed.runs[0]?.stages)).toContain('3 tests failed');

    const stuck = publication(['gate', 'publish']);
    const start = publicationObserveArgv(stuck, {
      stage: 'gate',
      state: 'running',
      durationMs: null,
    });
    expect(
      await runPublicationObserve({
        args: ['--root', ledger, ...start.slice(1)],
        write: () => {},
      }),
    ).toBe(0);
    const close = publicationObserveArgv(stuck, {
      stage: 'gate',
      state: 'running',
      durationMs: null,
    }).map((argument) => (argument === 'running' ? 'superseded' : argument));
    expect(
      await runPublicationObserve({
        args: ['--root', ledger, ...close.slice(1)],
        write: () => {},
      }),
    ).toBe(0);
    const closed = await readPublicationRuns({ root: ledger, limit: 10 });
    if (closed.status !== 'ok')
      throw new Error(`ledger page unreadable: ${closed.status}`);
    expect(closed.runs.find((entry) => entry.invocationId === stuck.id)?.state).toBe(
      'superseded',
    );
  });
});
