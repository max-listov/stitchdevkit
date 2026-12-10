import { describe, expect, test } from 'bun:test';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  documentVocabulary,
  writtenLabel,
} from '../../quality/src/document-vocabulary.ts';
import { activeBaselineFile, readActiveBaseline } from '../src/epochs/baseline-store.ts';
import { EpochRemoteError, type EpochTransport } from '../src/epochs/remote.ts';
import { createEpochHost, type EpochHost } from './epochs-host-fixture.ts';
import { inProcessTransport, stagedNodeEnvironment } from './epochs-node-fixture.ts';
import {
  CLOSED_JOURNALS,
  createEpochProject,
  type EpochProject,
  runEpoch,
  TEST_TEMPLATE,
} from './epochs-project-fixture.ts';

/** The node's clock: it names the epoch and stamps its start. Far ahead of the staged ledgers, whose records carry the real time. */
const HOST_TIME = new Date('2099-10-05T04:28:36.789Z');

async function stage(
  options: { journals?: readonly string[]; template?: string | null } = {},
) {
  const node: EpochHost = await createEpochHost();
  const project: EpochProject = await createEpochProject({
    journals: options.journals ?? CLOSED_JOURNALS,
    ...(options.template === null ? {} : { template: options.template ?? TEST_TEMPLATE }),
  });
  const environment = stagedNodeEnvironment(node, { now: () => HOST_TIME });
  const hostBaseline = () => readActiveBaseline(node.runtimeRoot);
  const journalFiles = () => readdir(path.join(project.root, 'docs/epochs'));
  return { node, project, environment, hostBaseline, journalFiles };
}

const NEW_JOURNAL = '2099-10-05-production.md';

describe('epoch open', () => {
  test('writes the host baseline and the journal, and then check, context, status and due all agree', async () => {
    const { project, environment, hostBaseline, node } = await stage();
    const opened = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
    });
    expect(opened.stderr).toBe('');
    expect(opened.exitCode).toBe(0);
    expect(opened.stdout).toContain('opened production/2099-10-05 (logical-boundary)');
    expect(await hostBaseline()).toMatchObject({
      epochId: 'production/2099-10-05',
      startedAt: '2099-10-05T04:28:36.000Z',
      auditNotBefore: '2099-10-07T04:28:36.000Z',
      cadence: 'P5D',
      scope: 'logical-boundary',
      releaseSha: node.subject.releaseSha,
    });
    const journal = await readFile(
      path.join(project.root, 'docs/epochs', NEW_JOURNAL),
      'utf8',
    );
    expect(journal).toContain('startedAt: 2099-10-05T04:28:36Z');
    expect(journal).toContain('Previous epoch: production/2026-09-01');
    expect(journal).toContain('`2026-10-01T00:00:00Z`');

    for (const command of ['check', 'context', 'status', 'due']) {
      const run = await runEpoch({
        project,
        environment,
        args: [command],
        now: HOST_TIME,
      });
      expect(`${command}: ${run.exitCode} ${run.stderr}`).toBe(`${command}: 0 `);
    }
    const status = await runEpoch({
      project,
      environment,
      args: ['status'],
      now: HOST_TIME,
    });
    expect(status.stdout).toContain('slices 0, last none');
  });

  test('a second open while the new epoch is active is refused', async () => {
    const { project, environment } = await stage();
    await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    const again = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
    });
    expect(again.exitCode).toBe(2);
    expect(again.stderr).toContain('production/2099-10-05 is still active');
  });

  test('an epoch id that already has a journal, even a closed one, is not opened again', async () => {
    const { project, environment } = await stage();
    await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    const file = path.join(project.root, 'docs/epochs', NEW_JOURNAL);
    await writeFile(
      file,
      `${(await readFile(file, 'utf8')).replace('status: active', 'status: closed')}\n## ${writtenLabel(documentVocabulary('ru'), 'epochSummary')}\n\nDone.\n`,
    );
    const again = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
    });
    expect(again.exitCode).toBe(2);
    expect(again.stderr).toContain('production/2099-10-05 already has a journal');
  });

  test('refuses while the previous journal is still active, before anything on the host changes', async () => {
    const { project, environment, hostBaseline } = await stage({
      journals: ['2026-09-24-production.md', ...CLOSED_JOURNALS],
    });
    const run = await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain('production/2026-09-24 is still active: close it first');
    expect(run.operations).toEqual([]);
    expect(await hostBaseline()).toBeNull();
  });

  test('refuses without the project template and says how to get it, changing nothing', async () => {
    const { project, environment, hostBaseline, journalFiles } = await stage({
      template: null,
    });
    const run = await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain('epoch init');
    expect(await hostBaseline()).toBeNull();
    expect(await journalFiles()).not.toContain(NEW_JOURNAL);
  });

  test('a template with a placeholder nobody defined is refused before the host is touched', async () => {
    const { project, environment, hostBaseline } = await stage({
      template: TEST_TEMPLATE.replace('{{subject}}', '{{subjectt}}'),
    });
    const run = await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain('{{subjectt}}');
    expect(await hostBaseline()).toBeNull();
  });

  test('a template whose journal would not match the baseline is refused', async () => {
    const { project, environment, hostBaseline } = await stage({
      template: TEST_TEMPLATE.replace('cadence: {{cadence}}', 'cadence: P1D'),
    });
    const run = await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    expect(run.exitCode).toBe(2);
    expect(run.stderr).toContain('cadence');
    expect(await hostBaseline()).toBeNull();
  });

  test('--confirm belongs to --reset', async () => {
    const { project, environment } = await stage();
    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--confirm', 'a'.repeat(64)],
      now: HOST_TIME,
    });
    expect(run.exitCode).toBe(2);
  });
});

describe('epoch open --reset', () => {
  test('without --confirm it lists the exact files and digest, offers the confirming command and changes nothing', async () => {
    const { node, project, environment, hostBaseline, journalFiles } = await stage();
    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--reset'],
      now: HOST_TIME,
    });
    expect(run.exitCode).toBe(1);
    expect(run.operations).toEqual(['subject', 'baseline-read', 'reset-preview']);
    expect(run.stdout).toContain(`truncate  ${node.file('api-out.log')}`);
    expect(run.stdout).toContain('remove    ');
    expect(run.stdout).toContain(node.file('backend.jsonl'));
    expect(run.stdout).toMatch(/epoch open --reset --confirm [0-9a-f]{64}/);
    expect(await readFile(node.file('api-out.log'), 'utf8')).toBe('out line\n');
    expect(await hostBaseline()).toBeNull();
    expect(await journalFiles()).not.toContain(NEW_JOURNAL);
  });

  test('a digest that is not the previewed list is refused by the node and nothing is reset', async () => {
    const { node, project, environment, hostBaseline } = await stage();
    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--reset', '--confirm', 'f'.repeat(64)],
      now: HOST_TIME,
    });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('epoch-reset-inventory-drift');
    expect(await readFile(node.file('api-out.log'), 'utf8')).toBe('out line\n');
    expect(await hostBaseline()).toBeNull();
  });

  test('with the previewed digest the logs are emptied first and the baseline is written after, as project-logs', async () => {
    const { node, project, environment, hostBaseline } = await stage();
    const preview = await runEpoch({
      project,
      environment,
      args: ['open', '--reset'],
      now: HOST_TIME,
    });
    const digest = /--confirm ([0-9a-f]{64})/.exec(preview.stdout)?.[1];
    if (!digest) throw new Error(preview.stdout);

    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--reset', '--confirm', digest],
      now: HOST_TIME,
    });
    expect(run.stderr).toBe('');
    expect(run.exitCode).toBe(0);
    expect(run.operations).toEqual([
      'subject',
      'baseline-read',
      'reset-execute',
      'baseline-write',
    ]);
    expect(await readFile(node.file('api-out.log'), 'utf8')).toBe('');
    expect(await readFile(node.file('backend.jsonl'), 'utf8')).toContain('project');
    expect(await hostBaseline()).toMatchObject({ scope: 'project-logs' });
    const journal = await readFile(
      path.join(project.root, 'docs/epochs', NEW_JOURNAL),
      'utf8',
    );
    expect(journal).toContain('scope: project-logs');
  });

  test('a reset whose readiness check fails is reported and starts no epoch', async () => {
    const { node, project, environment, hostBaseline, journalFiles } = await stage();
    const preview = await runEpoch({
      project,
      environment,
      args: ['open', '--reset'],
      now: HOST_TIME,
    });
    const digest = /--confirm ([0-9a-f]{64})/.exec(preview.stdout)?.[1];
    if (!digest) throw new Error(preview.stdout);
    const run = await runEpoch({
      project,
      environment: {
        ...environment,
        inspectWriters: async (input) => ({
          schema: 'route-log-writer-receipt/v1',
          inventorySha256: input.inventorySha256,
          capturedAt: new Date().toISOString(),
          sources: [],
          status: 'unresolved',
          reasons: ['writer-not-open:test'],
        }),
      },
      args: ['open', '--reset', '--confirm', digest],
      now: HOST_TIME,
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('reset ambiguous');
    expect(run.stdout).toContain('check route-writers failed');
    expect(run.operations).not.toContain('baseline-write');
    expect(await Bun.file(activeBaselineFile(node.runtimeRoot)).exists()).toBeFalse();
    expect(await hostBaseline()).toBeNull();
    expect(await journalFiles()).not.toContain(NEW_JOURNAL);
  });
});

describe('epoch open --reset and the project probe', () => {
  async function resetWithProbe(script: string) {
    const { node, project, environment, hostBaseline } = await stage();
    await writeFile(path.join(project.root, 'probe.ts'), script);
    const epochs = { probe: 'probe.ts' };
    const preview = await runEpoch({
      project,
      environment,
      args: ['open', '--reset'],
      now: HOST_TIME,
      epochs,
    });
    const digest = /--confirm ([0-9a-f]{64})/.exec(preview.stdout)?.[1];
    if (!digest) throw new Error(preview.stdout);
    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--reset', '--confirm', digest],
      now: HOST_TIME,
      epochs,
    });
    return { run, node, hostBaseline };
  }

  test('a probe that fails after the reset keeps the epoch from starting, and says why', async () => {
    const { run, node, hostBaseline } = await resetWithProbe('process.exit(3);');
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('project probe failed (probe-exit-3)');
    expect(run.operations).not.toContain('baseline-write');
    expect(await hostBaseline()).toBeNull();
    expect(await readFile(node.file('api-out.log'), 'utf8')).toBe('');
  });

  test('a probe that answers lets the epoch start', async () => {
    const { run, hostBaseline } = await resetWithProbe(
      'console.log(JSON.stringify({ metrics: [] }));',
    );
    expect(run.exitCode).toBe(0);
    expect((await hostBaseline())?.scope).toBe('project-logs');
  });
});

describe('epoch open --reset when the answer to the reset is lost', () => {
  test('says the outcome is unknown and sends the operator to a new preview, not to the same digest', async () => {
    const { project, environment, hostBaseline } = await stage();
    const preview = await runEpoch({
      project,
      environment,
      args: ['open', '--reset'],
      now: HOST_TIME,
    });
    const digest = /--confirm ([0-9a-f]{64})/.exec(preview.stdout)?.[1];
    if (!digest) throw new Error(preview.stdout);
    const node = inProcessTransport(environment);
    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--reset', '--confirm', digest],
      now: HOST_TIME,
      transport: async (request) => {
        const response = await node(request);
        if (request.op === 'reset-execute')
          throw new EpochRemoteError('node-timeout', 'reset-execute on the node');
        return response;
      },
    });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('the outcome of the reset is unknown');
    expect(run.stderr).toContain('epoch-remote-node-timeout');
    expect(run.stderr).toContain('without --confirm for a new preview');
    expect(run.operations).not.toContain('baseline-write');
    expect(await hostBaseline()).toBeNull();
  });
});

describe('epoch open recovers', () => {
  test('a journal lost after the baseline was written is completed by running open again', async () => {
    const { project, environment, hostBaseline } = await stage();
    await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    await rm(path.join(project.root, 'docs/epochs', NEW_JOURNAL));
    await writeFile(path.join(project.root, 'unrelated.txt'), 'x');
    const again = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
    });
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain('unchanged production/2099-10-05');
    expect(await hostBaseline()).toMatchObject({ startedAt: '2099-10-05T04:28:36.000Z' });
    const check = await runEpoch({
      project,
      environment,
      args: ['check'],
      now: HOST_TIME,
    });
    expect(check.exitCode).toBe(0);
  });
});

describe('epoch open re-run with a clock that keeps moving', () => {
  /** A node whose clock advances by the given steps between calls of the test, as a real one does. */
  async function stageWithClock() {
    const staged = await stage();
    let time = HOST_TIME;
    const environment = stagedNodeEnvironment(staged.node, { now: () => time });
    return {
      ...staged,
      environment,
      advance: (milliseconds: number) => {
        time = new Date(time.getTime() + milliseconds);
      },
    };
  }

  test('a journal lost after the baseline was written is completed with the recorded start and audit floor', async () => {
    const { project, environment, hostBaseline, advance } = await stageWithClock();
    await runEpoch({ project, environment, args: ['open'], now: HOST_TIME });
    const recorded = await hostBaseline();
    await rm(path.join(project.root, 'docs/epochs', NEW_JOURNAL));
    advance(84_000);
    const again = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
    });
    expect(again.stderr).toBe('');
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain('unchanged production/2099-10-05');
    expect(await hostBaseline()).toEqual(recorded);
    expect(
      (await runEpoch({ project, environment, args: ['check'], now: HOST_TIME }))
        .exitCode,
    ).toBe(0);
  });

  test('a lost answer to the baseline write is completed the next day by the recorded epoch, not a new one', async () => {
    const { node, project, environment, hostBaseline, advance, journalFiles } =
      await stageWithClock();
    const node_ = inProcessTransport(environment);
    const first = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
      transport: async (request) => {
        const response = await node_(request);
        if (request.op === 'baseline-write')
          throw new EpochRemoteError('node-timeout', 'the answer was lost');
        return response;
      },
    });
    expect(first.exitCode).toBe(1);
    expect(await journalFiles()).not.toContain(NEW_JOURNAL);
    const recorded = await hostBaseline();
    advance(26 * 3_600_000);
    const again = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
    });
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain('unchanged production/2099-10-05');
    expect(await hostBaseline()).toEqual(recorded);
    expect(await journalFiles()).toContain(NEW_JOURNAL);
    expect(
      await readdir(path.join(node.runtimeRoot, 'state/runtime/epochs')),
    ).not.toContain('closed');
  });

  test('a reset is not repeated when its epoch is already recorded', async () => {
    const { node, project, environment, advance } = await stageWithClock();
    const preview = await runEpoch({
      project,
      environment,
      args: ['open', '--reset'],
      now: HOST_TIME,
    });
    const digest = /--confirm ([0-9a-f]{64})/.exec(preview.stdout)?.[1];
    if (!digest) throw new Error(preview.stdout);
    await runEpoch({
      project,
      environment,
      args: ['open', '--reset', '--confirm', digest],
      now: HOST_TIME,
    });
    await rm(path.join(project.root, 'docs/epochs', NEW_JOURNAL));
    await writeFile(node.file('api-out.log'), 'written after the reset\n');
    advance(60_000);
    const again = await runEpoch({
      project,
      environment,
      args: ['open', '--reset', '--confirm', digest],
      now: HOST_TIME,
    });
    expect(again.exitCode).toBe(0);
    expect(again.operations).not.toContain('reset-execute');
    expect(await readFile(node.file('api-out.log'), 'utf8')).toBe(
      'written after the reset\n',
    );
  });
});

describe('epoch open when the serving release changes during the open', () => {
  const SWITCHED = 'd'.repeat(40);

  /** The node switches to another release right after it answers `after`. */
  function switchingAfter(
    node: EpochHost,
    environment: Parameters<typeof inProcessTransport>[0],
    after: 'subject' | 'reset-execute',
  ): EpochTransport {
    const inner = inProcessTransport(environment);
    return async (request) => {
      const response = await inner(request);
      if (request.op === after) node.subject.releaseSha = SWITCHED;
      return response;
    };
  }

  test('after a reset the refusal says the logs are already reset and nothing resets again', async () => {
    const { node, project, environment, hostBaseline } = await stage();
    const preview = await runEpoch({
      project,
      environment,
      args: ['open', '--reset'],
      now: HOST_TIME,
    });
    const digest = /--confirm ([0-9a-f]{64})/.exec(preview.stdout)?.[1];
    if (!digest) throw new Error(preview.stdout);
    const run = await runEpoch({
      project,
      environment,
      args: ['open', '--reset', '--confirm', digest],
      now: HOST_TIME,
      transport: switchingAfter(node, environment, 'reset-execute'),
    });
    expect(run.exitCode).toBe(1);
    expect(
      run.operations.filter((operation) => operation === 'reset-execute'),
    ).toHaveLength(1);
    expect(run.stderr).toContain('epoch-serving-release-changed');
    expect(run.stderr).toContain('already reset');
    expect(run.stderr).toContain('ccccccc');
    expect(run.stderr).toContain(SWITCHED);
    expect(run.stderr).toContain('`epoch open` without --reset');
    expect(await readFile(node.file('api-out.log'), 'utf8')).toBe('');
    expect(await hostBaseline()).toBeNull();
  });

  test('without a reset the refusal asks for the open to be repeated', async () => {
    const { node, project, environment, hostBaseline, journalFiles } = await stage();
    const run = await runEpoch({
      project,
      environment,
      args: ['open'],
      now: HOST_TIME,
      transport: switchingAfter(node, environment, 'subject'),
    });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain('epoch-serving-release-changed');
    expect(run.stderr).toContain('repeat `epoch open`');
    expect(run.stderr).not.toContain('already reset');
    expect(await hostBaseline()).toBeNull();
    expect(await journalFiles()).not.toContain(NEW_JOURNAL);
  });
});
