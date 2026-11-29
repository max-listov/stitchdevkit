import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { participantsOf } from '../../quality/src/backlog-contract-journal.ts';
import {
  documentVocabulary,
  writtenLabel,
} from '../../quality/src/document-vocabulary.ts';
import { inspectEpochJournals } from '../../quality/src/epoch-conformance.ts';
import { ownerEnvironment } from '../../quality/test/fixtures/owner-zone.ts';
import {
  EPOCH_BASELINE_SCHEMA,
  EpochBaselineSchema,
} from '../src/epochs/baseline-contract.ts';
import {
  activeBaselineFile,
  openBaseline,
  readActiveBaseline,
} from '../src/epochs/baseline-store.ts';
import { initEpochTemplates } from '../src/epochs/init.ts';
import { runEpochCli } from '../src/epochs/repo-cli.ts';
import { createEpochHost } from './epochs-host-fixture.ts';
import {
  inProcessTransport,
  stagedNodeEnvironment,
  stagedProject,
} from './epochs-node-fixture.ts';

const tempRoot = temporaryRoots();
const ownerEnv = await ownerEnvironment();
const QUALITY_CLI = path.resolve(import.meta.dir, '../../quality/src/semantic-cli.ts');
const HOST_TIME = new Date('2026-10-05T04:28:36.789Z');
const CUTOFF = '2026-10-01 00:00 +08:00';
const APP_ADDRESS = 'host-a:app/0198a3c4-7b1e-7d2a-9f10-3c5d2e8a1b64';

async function setupProject(options: {
  policy?: 'own-private' | 'public-source' | 'client-source';
  vocabulary?: 'en' | 'ru';
  project?: string;
  epochParticipantSince?: string;
  participantSessionNameSince?: string;
  participantProjectSince?: string;
}) {
  const root = await tempRoot('epochs-participants-');
  await mkdir(path.join(root, 'docs/epochs'), { recursive: true });
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/epochs',
          ...(options.project === undefined ? {} : { project: options.project }),
          ...(options.policy === undefined ? {} : { policy: options.policy }),
        },
        rules: {
          vocabulary: options.vocabulary ?? 'en',
          ...(options.epochParticipantSince === undefined
            ? {}
            : { epochParticipantSince: options.epochParticipantSince }),
          ...(options.participantSessionNameSince === undefined
            ? {}
            : {
                participantIdentitySince: options.participantSessionNameSince,
                participantSessionNameSince: options.participantSessionNameSince,
              }),
          ...(options.participantProjectSince === undefined
            ? {}
            : {
                participantIdentitySince: options.participantProjectSince,
                participantProjectSince: options.participantProjectSince,
              }),
        },
      },
      null,
      2,
    )}\n`,
  );
  await initEpochTemplates({
    projectRoot: root,
    force: true,
    write: () => {},
  });
  return root;
}

describe('epoch participant identity in baselines, templates, open and conformance', () => {
  test('legacy active.json baselines without openedBy remain readable and new baselines persist openedBy', async () => {
    const node = await createEpochHost();
    const legacy = {
      schema: EPOCH_BASELINE_SCHEMA,
      epochId: 'production/2026-09-01',
      subject: node.subject.identity,
      startedAt: '2026-09-01T00:00:00.000Z',
      releaseSha: node.subject.releaseSha,
      auditNotBefore: '2026-09-03T00:00:00.000Z',
      cadence: 'P5D',
      scope: 'logical-boundary',
    };
    const file = activeBaselineFile(node.runtimeRoot);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(legacy)}\n`);

    const parsed = await readActiveBaseline(node.runtimeRoot);
    expect(parsed).toEqual(EpochBaselineSchema.parse(legacy));
    expect(parsed?.openedBy).toBeUndefined();

    const openedBy = {
      role: 'authored',
      event: 'open',
      harness: 'Codex CLI',
      model: 'Model 1',
      address: APP_ADDRESS,
      title: 'Epoch Session',
      project: 'epochs-app',
      at: '2026-10-05 11:28 +07:00',
    };
    const opened = await openBaseline({
      runtimeRoot: node.runtimeRoot,
      request: {
        epochId: 'production/2026-10-05',
        subject: node.subject.identity,
        releaseSha: node.subject.releaseSha,
        cadence: 'P5D',
        scope: 'logical-boundary',
        openedBy,
      },
      now: () => HOST_TIME,
    });
    expect(opened.outcome).toBe('replaced');
    expect(opened.baseline.openedBy).toEqual(openedBy);
    expect((await readActiveBaseline(node.runtimeRoot))?.openedBy).toEqual(openedBy);
  });

  test('epoch init localizes EN and RU templates with opening, slice and closing attribution', async () => {
    const enRoot = await setupProject({ vocabulary: 'en', policy: 'own-private' });
    const enJournal = await readFile(
      path.join(enRoot, 'docs/epochs/_template-journal.md'),
      'utf8',
    );
    const enSlice = await readFile(
      path.join(enRoot, 'docs/epochs/_template-slice.md'),
      'utf8',
    );
    expect(enJournal).toContain('| opened by | {{openedBy}} |');
    expect(enJournal).toContain('| closed by | — |');
    expect(enSlice).toContain('| conducted by |');

    const ruVocab = documentVocabulary('ru');
    const ruRoot = await setupProject({ vocabulary: 'ru', policy: 'own-private' });
    const ruJournal = await readFile(
      path.join(ruRoot, 'docs/epochs/_template-journal.md'),
      'utf8',
    );
    const ruSlice = await readFile(
      path.join(ruRoot, 'docs/epochs/_template-slice.md'),
      'utf8',
    );
    expect(ruJournal).toContain(
      `| ${ruVocab.epochAttribution.openedBy} | {{openedBy}} |`,
    );
    expect(ruJournal).toContain(`| ${ruVocab.epochAttribution.closedBy} | — |`);
    expect(ruJournal).toContain(`## ${writtenLabel(ruVocab, 'epochReleases')}`);
    expect(ruSlice).toContain(`### ${writtenLabel(ruVocab, 'slice')} N —`);
    expect(ruSlice).toContain(`| ${ruVocab.epochAttribution.conductedBy} |`);
  });

  test('epoch open records participant in host baseline and journal, stamp appends slice and close, and next open requires closing participant', async () => {
    const node = await createEpochHost();
    const projectRoot = await setupProject({
      policy: 'own-private',
      vocabulary: 'en',
      project: 'epochs-app',
      epochParticipantSince: CUTOFF,
      participantProjectSince: CUTOFF,
    });
    const env = stagedNodeEnvironment(node, { now: () => HOST_TIME });
    const runOpen = async (args: string[], time = HOST_TIME) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runEpochCli({
        project: stagedProject,
        projectRoot,
        args,
        transport: inProcessTransport(env),
        now: () => time,
        environment: ownerEnv,
        write: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });
      return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
    };

    // Missing --participant is refused when epochParticipantSince is active.
    const refusedNoParticipant = await runOpen(['open', '--subject', 'production']);
    expect(refusedNoParticipant.exitCode).toBe(2);
    expect(refusedNoParticipant.stderr).toContain('epoch-participant-required');

    // Opening with --participant writes openedBy into host baseline and journal frontmatter + table.
    const participantJson = JSON.stringify({
      role: 'authored',
      harness: 'Codex CLI',
      model: 'Model 1',
      address: APP_ADDRESS,
      title: 'Epoch Worker',
    });
    const opened = await runOpen([
      'open',
      '--subject',
      'production',
      '--participant',
      participantJson,
    ]);
    expect(opened.exitCode, opened.stderr).toBe(0);

    const baseline = await readActiveBaseline(node.runtimeRoot);
    expect(baseline?.openedBy).toEqual({
      role: 'authored',
      event: 'open',
      harness: 'Codex CLI',
      model: 'Model 1',
      address: APP_ADDRESS,
      title: 'Epoch Worker',
      project: 'epochs-app',
      at: '2026-10-05 11:28 +07:00',
    });

    const journalPath = path.join(projectRoot, 'docs/epochs/2026-10-05-production.md');
    const journalText = await readFile(journalPath, 'utf8');
    expect(journalText).toContain('participants:');
    expect(journalText).toContain('event: open');
    expect(journalText).toContain('project: epochs-app');
    expect(journalText).toContain('| opened by | Codex CLI · Model 1');

    // Active journal conforms cleanly.
    expect((await inspectEpochJournals({ root: projectRoot })).findings).toEqual([]);

    // Append Slice 1 without participant -> epochs conformance flags missing slice:1 participant.
    await writeFile(
      journalPath,
      `${journalText}\n### Slice 1 — first check, \`2026-10-08T06:00:00Z\`\n\nAll good.\n`,
    );
    const missingSlice = await inspectEpochJournals({ root: projectRoot });
    expect(missingSlice.findings).toEqual([
      expect.objectContaining({
        rule: 'epoch-participant-missing',
        message: expect.stringContaining('slice:1'),
      }),
    ]);

    // Stamp slice:1 participant using devkit-quality stamp --participant.
    const stampedSlice = await runProcess(
      [
        process.execPath,
        QUALITY_CLI,
        'stamp',
        '--participant',
        JSON.stringify({
          role: 'validated',
          event: 'slice:1',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Slice Worker',
        }),
        journalPath,
      ],
      projectRoot,
      { environmentWith: ownerEnv },
    );
    expect(stampedSlice.exitCode, stampedSlice.stderr).toBe(0);
    expect((await inspectEpochJournals({ root: projectRoot })).findings).toEqual([]);

    // Close the journal WITHOUT closing participant -> conformance flags missing event: close,
    // and opening the next epoch refuses.
    const withSlice = await readFile(journalPath, 'utf8');
    await writeFile(
      journalPath,
      `${withSlice.replace('status: active', 'status: closed')}\n## Epoch summary\n\nClosed.\n`,
    );
    const missingClose = await inspectEpochJournals({ root: projectRoot });
    expect(missingClose.findings).toEqual([
      expect.objectContaining({
        rule: 'epoch-participant-missing',
        message: expect.stringContaining('event: close'),
      }),
    ]);

    const nextDay = new Date('2026-10-10T04:28:36.789Z');
    const nextEnv = stagedNodeEnvironment(node, { now: () => nextDay });
    const refusedNext = await runEpochCli({
      project: stagedProject,
      projectRoot,
      args: ['open', '--subject', 'production', '--participant', participantJson],
      transport: inProcessTransport(nextEnv),
      now: () => nextDay,
      environment: ownerEnv,
      write: () => {},
      stderr: () => {},
    });
    expect(refusedNext).toBe(2);

    // Stamp closing participant (event: close) -> conformance passes AND next epoch opens cleanly.
    const stampedClose = await runProcess(
      [
        process.execPath,
        QUALITY_CLI,
        'stamp',
        '--participant',
        JSON.stringify({
          role: 'edited',
          event: 'close',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Close Worker',
        }),
        journalPath,
      ],
      projectRoot,
      { environmentWith: ownerEnv },
    );
    expect(stampedClose.exitCode, stampedClose.stderr).toBe(0);
    expect((await inspectEpochJournals({ root: projectRoot })).findings).toEqual([]);

    const closedContent = await readFile(journalPath, 'utf8');
    const entries = participantsOf(
      closedContent.slice(4, closedContent.indexOf('\n---', 4)),
    );
    expect(entries.map((entry) => entry.event)).toEqual(['open', 'slice:1', 'close']);

    const nextStderr: string[] = [];
    const openedNext = await runEpochCli({
      project: stagedProject,
      projectRoot,
      args: ['open', '--subject', 'production', '--participant', participantJson],
      transport: inProcessTransport(nextEnv),
      now: () => nextDay,
      environment: ownerEnv,
      write: () => {},
      stderr: (line) => nextStderr.push(line),
    });
    expect(openedNext, nextStderr.join('\n')).toBe(0);
  });

  test('historical epochs before epochParticipantSince pass while public/client repos reject private routing leaks', async () => {
    const privateRoot = await setupProject({
      policy: 'own-private',
      vocabulary: 'en',
      epochParticipantSince: CUTOFF,
    });
    // Historical closed journal started before CUTOFF with no participants passes cleanly.
    await writeFile(
      path.join(privateRoot, 'docs/epochs/2026-09-01-production.md'),
      [
        '---',
        'status: closed',
        'epochId: production/2026-09-01',
        'startedAt: 2026-09-01T00:00:00Z',
        '---',
        '',
        '## Epoch summary',
        '',
        'Historical epoch.',
        '',
      ].join('\n'),
    );
    expect((await inspectEpochJournals({ root: privateRoot })).findings).toEqual([]);

    // Active journal after CUTOFF with bad address/model fails with epoch-participant-invalid.
    await writeFile(
      path.join(privateRoot, 'docs/epochs/2026-10-05-production.md'),
      [
        '---',
        'status: active',
        'epochId: production/2026-10-05',
        'startedAt: 2026-10-05T04:28:36Z',
        'releaseSha: 8bf393685ee96d16ce8955982b0506b50276debc',
        'auditNotBefore: 2026-10-07T04:28:36Z',
        'cadence: P5D',
        'scope: logical-boundary',
        'participants:',
        '  - role: authored',
        '    event: open',
        '    harness: Codex CLI',
        '    model: unknown',
        '    address: not a route key',
        '    at: 2026-10-05 11:28 +07:00',
        '---',
        '',
        '## Slices',
        '',
      ].join('\n'),
    );
    const badPrivate = await inspectEpochJournals({ root: privateRoot });
    expect(
      badPrivate.findings.some(
        (finding) =>
          finding.rule === 'epoch-participant-invalid' &&
          finding.message.includes('model'),
      ),
    ).toBeTrue();
    expect(
      badPrivate.findings.some(
        (finding) =>
          finding.rule === 'epoch-participant-invalid' &&
          finding.message.includes('address'),
      ),
    ).toBeTrue();

    // Negative control: public-source and client-source reject address, title and project in epoch participants.
    const nonPrivatePolicies: readonly ('public-source' | 'client-source')[] = [
      'public-source',
      'client-source',
    ];
    for (const policy of nonPrivatePolicies) {
      const publicRoot = await setupProject({
        policy,
        vocabulary: 'en',
        epochParticipantSince: CUTOFF,
      });
      await writeFile(
        path.join(publicRoot, 'docs/epochs/2026-10-05-production.md'),
        [
          '---',
          'status: active',
          'epochId: production/2026-10-05',
          'startedAt: 2026-10-05T04:28:36Z',
          'releaseSha: 8bf393685ee96d16ce8955982b0506b50276debc',
          'auditNotBefore: 2026-10-07T04:28:36Z',
          'cadence: P5D',
          'scope: logical-boundary',
          'participants:',
          '  - role: authored',
          '    event: open',
          '    harness: Codex CLI',
          '    model: Model 1',
          `    address: ${APP_ADDRESS}`,
          '    title: Private Session',
          '    project: internal-app',
          '    at: 2026-10-05 11:28 +07:00',
          '---',
          '',
          '## Slices',
          '',
        ].join('\n'),
      );
      const leaked = await inspectEpochJournals({ root: publicRoot });
      expect(
        leaked.findings.filter((f) => f.rule === 'epoch-participant-invalid').length,
        policy,
      ).toBe(3);

      // Positive control: public-source epoch open strips address/title/project cleanly.
      const node = await createEpochHost();
      const env = stagedNodeEnvironment(node, { now: () => HOST_TIME });
      const cleanRoot = await setupProject({
        policy,
        vocabulary: 'en',
        project: 'internal-app',
        epochParticipantSince: CUTOFF,
      });
      const exitCode = await runEpochCli({
        project: stagedProject,
        projectRoot: cleanRoot,
        args: [
          'open',
          '--subject',
          'production',
          '--participant',
          JSON.stringify({
            role: 'authored',
            harness: 'Codex CLI',
            model: 'Model 1',
            address: APP_ADDRESS,
            title: 'Private Session',
            project: 'internal-app',
          }),
        ],
        transport: inProcessTransport(env),
        now: () => HOST_TIME,
        environment: ownerEnv,
        write: () => {},
        stderr: () => {},
      });
      expect(exitCode, policy).toBe(0);
      const publicJournal = await readFile(
        path.join(cleanRoot, 'docs/epochs/2026-10-05-production.md'),
        'utf8',
      );
      expect(publicJournal).not.toContain(APP_ADDRESS);
      expect(publicJournal).not.toContain('Private Session');
      expect(publicJournal).not.toContain('internal-app');
      expect((await inspectEpochJournals({ root: cleanRoot })).findings).toEqual([]);
    }
  });

  test('catches missing second slice, stray close/phantom slice on active journal, non-monotonic at, policy-required, pre-cutoff public leak, and corrupt passport in epoch init', async () => {
    // 1. Corrupt .passport.json in epoch init must fail (never silently default to English).
    const corruptRoot = await tempRoot('epochs-corrupt-passport-');
    await writeFile(path.join(corruptRoot, '.passport.json'), '{ broken json');
    await expect(
      initEpochTemplates({ projectRoot: corruptRoot, force: false, write: () => {} }),
    ).rejects.toThrow('.passport.json');

    // 2. Two slices where Slice 1 is attributed and Slice 2 is missing -> flags slice:2 specifically.
    const twoSliceRoot = await setupProject({
      policy: 'own-private',
      vocabulary: 'en',
      project: 'epochs-app',
      epochParticipantSince: CUTOFF,
    });
    await writeFile(
      path.join(twoSliceRoot, 'docs/epochs/2026-10-05-production.md'),
      [
        '---',
        'status: active',
        'epochId: production/2026-10-05',
        'startedAt: 2026-10-05T04:28:36Z',
        'releaseSha: 8bf393685ee96d16ce8955982b0506b50276debc',
        'auditNotBefore: 2026-10-07T04:28:36Z',
        'cadence: P5D',
        'scope: logical-boundary',
        'participants:',
        '  - role: authored',
        '    event: open',
        '    harness: Codex CLI',
        '    model: Model 1',
        `    address: ${APP_ADDRESS}`,
        '    title: Opener',
        '    project: epochs-app',
        '    at: 2026-10-05 11:28 +07:00',
        '  - role: validated',
        '    event: slice:1',
        '    harness: Codex CLI',
        '    model: Model 1',
        `    address: ${APP_ADDRESS}`,
        '    title: Slice One',
        '    project: epochs-app',
        '    at: 2026-10-08 11:00 +07:00',
        '---',
        '',
        '## Slices',
        '',
        '### Slice 1 — first, `2026-10-08T04:00:00Z`',
        '',
        'Clean.',
        '',
        '### Slice 2 — second, `2026-10-13T04:00:00Z`',
        '',
        'Clean.',
        '',
      ].join('\n'),
    );
    const twoSliceFindings = (await inspectEpochJournals({ root: twoSliceRoot }))
      .findings;
    expect(twoSliceFindings).toEqual([
      expect.objectContaining({
        rule: 'epoch-participant-missing',
        message: expect.stringContaining('slice:2'),
      }),
    ]);

    // 3. Active journal with stray event: close, phantom slice:99, and non-monotonic timestamps.
    await writeFile(
      path.join(twoSliceRoot, 'docs/epochs/2026-10-05-production.md'),
      [
        '---',
        'status: active',
        'epochId: production/2026-10-05',
        'startedAt: 2026-10-05T04:28:36Z',
        'releaseSha: 8bf393685ee96d16ce8955982b0506b50276debc',
        'auditNotBefore: 2026-10-07T04:28:36Z',
        'cadence: P5D',
        'scope: logical-boundary',
        'participants:',
        '  - role: authored',
        '    event: open',
        '    harness: Codex CLI',
        '    model: Model 1',
        `    address: ${APP_ADDRESS}`,
        '    title: Opener',
        '    project: epochs-app',
        '    at: 2026-10-08 11:00 +07:00',
        '  - role: validated',
        '    event: slice:99',
        '    harness: Codex CLI',
        '    model: Model 1',
        `    address: ${APP_ADDRESS}`,
        '    title: Phantom',
        '    project: epochs-app',
        '    at: 2026-10-05 11:28 +07:00',
        '  - role: edited',
        '    event: close',
        '    harness: Codex CLI',
        '    model: Model 1',
        `    address: ${APP_ADDRESS}`,
        '    title: Premature Close',
        '    project: epochs-app',
        '    at: 2026-10-09 11:00 +07:00',
        '---',
        '',
        '## Slices',
        '',
      ].join('\n'),
    );
    const strayFindings = (await inspectEpochJournals({ root: twoSliceRoot })).findings;
    expect(strayFindings.some((f) => f.message.includes('earlier than'))).toBeTrue();
    expect(strayFindings.some((f) => f.message.includes('slice:99'))).toBeTrue();
    expect(strayFindings.some((f) => f.message.includes('event: close'))).toBeTrue();

    // 4. epochParticipantSince without identity.policy -> epoch-participant-policy-required.
    const noPolicyRoot = await tempRoot('epochs-no-policy-');
    await mkdir(path.join(noPolicyRoot, 'docs/epochs'), { recursive: true });
    await writeFile(
      path.join(noPolicyRoot, '.passport.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/no-policy' },
        rules: { vocabulary: 'en', epochParticipantSince: CUTOFF },
      })}\n`,
    );
    await writeFile(
      path.join(noPolicyRoot, 'docs/epochs/2026-10-05-production.md'),
      [
        '---',
        'status: active',
        'epochId: production/2026-10-05',
        'startedAt: 2026-10-05T04:28:36Z',
        'releaseSha: 8bf393685ee96d16ce8955982b0506b50276debc',
        'auditNotBefore: 2026-10-07T04:28:36Z',
        'cadence: P5D',
        'scope: logical-boundary',
        '---',
        '',
        '## Slices',
        '',
      ].join('\n'),
    );
    expect((await inspectEpochJournals({ root: noPolicyRoot })).findings).toEqual([
      expect.objectContaining({ rule: 'epoch-participant-policy-required' }),
    ]);

    // 5. Pre-cutoff public-source journal carrying private routing fields is still refused.
    const preCutoffPublic = await setupProject({
      policy: 'public-source',
      vocabulary: 'en',
      epochParticipantSince: CUTOFF,
    });
    await writeFile(
      path.join(preCutoffPublic, 'docs/epochs/2026-09-01-production.md'),
      [
        '---',
        'status: closed',
        'epochId: production/2026-09-01',
        'startedAt: 2026-09-01T00:00:00Z',
        'participants:',
        '  - role: authored',
        '    event: open',
        '    harness: Codex CLI',
        '    model: Model 1',
        `    address: ${APP_ADDRESS}`,
        '    project: leaked-project',
        '    at: 2026-09-01 07:00 +07:00',
        '---',
        '',
        '## Epoch summary',
        '',
        'Historical.',
        '',
      ].join('\n'),
    );
    const preCutoffFindings = (await inspectEpochJournals({ root: preCutoffPublic }))
      .findings;
    expect(
      preCutoffFindings.filter((f) => f.rule === 'epoch-participant-invalid').length,
    ).toBe(2);

    // 6. RU localized template end-to-end: epoch open --participant --project -> inspectEpochJournals passes,
    //    and invalid CLI combinations (--adopt --participant, event=close) are refused.
    const node = await createEpochHost();
    const env = stagedNodeEnvironment(node, { now: () => HOST_TIME });
    const ruRoot = await setupProject({
      policy: 'own-private',
      vocabulary: 'ru',
      project: 'ru-epochs-app',
      epochParticipantSince: CUTOFF,
    });
    const badAdopt = await runEpochCli({
      project: stagedProject,
      projectRoot: ruRoot,
      args: [
        'open',
        '--adopt',
        '--participant',
        JSON.stringify({
          role: 'authored',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Ru Opener',
        }),
      ],
      transport: inProcessTransport(env),
      now: () => HOST_TIME,
      environment: ownerEnv,
      write: () => {},
      stderr: () => {},
    });
    expect(badAdopt).toBe(2);

    const badEvent = await runEpochCli({
      project: stagedProject,
      projectRoot: ruRoot,
      args: [
        'open',
        '--subject',
        'production',
        '--participant',
        JSON.stringify({
          role: 'edited',
          event: 'close',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Wrong Event',
        }),
      ],
      transport: inProcessTransport(env),
      now: () => HOST_TIME,
      environment: ownerEnv,
      write: () => {},
      stderr: () => {},
    });
    expect(badEvent).toBe(2);

    const ruOpenErr: string[] = [];
    const ruOpened = await runEpochCli({
      project: stagedProject,
      projectRoot: ruRoot,
      args: [
        'open',
        '--subject',
        'production',
        '--project',
        'override-project',
        '--participant',
        JSON.stringify({
          role: 'authored',
          harness: 'Codex CLI',
          model: 'Model 1',
          address: APP_ADDRESS,
          title: 'Ru Opener',
        }),
      ],
      transport: inProcessTransport(env),
      now: () => HOST_TIME,
      environment: ownerEnv,
      write: () => {},
      stderr: (line) => ruOpenErr.push(line),
    });
    expect(ruOpened, ruOpenErr.join('\n')).toBe(0);
    const ruJournal = await readFile(
      path.join(ruRoot, 'docs/epochs/2026-10-05-production.md'),
      'utf8',
    );
    expect(ruJournal).toContain('project: override-project');
    expect(ruJournal).toContain(
      `| ${documentVocabulary('ru').epochAttribution.openedBy} | Codex CLI · Model 1`,
    );
    expect((await inspectEpochJournals({ root: ruRoot })).findings).toEqual([]);
  });
});
