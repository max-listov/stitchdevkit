import { describe, expect, test } from 'bun:test';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  ReleaseMigrationsAuditSchema,
  ReleaseTimingBreakdownSchema,
} from '../../src/release-observability.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import {
  ReleaseIntentDeclarationSchema,
  sealReleaseIntentDeclaration,
} from '../src/release/intent-evidence.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';
import { buildDeployTimingBreakdown } from '../src/release/verified-release-event-contract.ts';
import {
  collectAutoReleaseIntent,
  collectClosedWorkItems,
} from '../src/release/work-items-collect.ts';

const tempRoot = temporaryRoots();

function stageTiming(
  id: 'sync' | 'prepare' | 'build' | 'migrate' | 'database-gates' | 'activate' | 'verify',
  durationMs: number,
) {
  return {
    id,
    startedAt: '2026-12-05T10:00:00.000Z',
    finishedAt: '2026-12-05T10:00:01.000Z',
    durationMs,
    commandDurationMs: durationMs,
    commandWaitMs: 0,
    operations: [],
    unaccountedMs: 0,
  };
}

describe('ReleaseMigrationsAuditSchema and timing split', () => {
  test('validates applied, none, not-applicable and not-measured audits and rejects contradictory states', () => {
    expect(
      ReleaseMigrationsAuditSchema.parse({
        status: 'applied',
        count: 2,
        names: ['001_init', '002_index'],
      }),
    ).toEqual({
      status: 'applied',
      count: 2,
      names: ['001_init', '002_index'],
    });
    expect(
      ReleaseMigrationsAuditSchema.parse({ status: 'none', count: 0, names: [] }),
    ).toEqual({ status: 'none', count: 0, names: [] });
    expect(
      ReleaseMigrationsAuditSchema.parse({
        status: 'not-applicable',
        reason: 'rollback',
      }),
    ).toEqual({ status: 'not-applicable', reason: 'rollback' });
    expect(
      ReleaseMigrationsAuditSchema.parse({
        status: 'not-measured',
        reason: 'migration-outcome-unknown',
      }),
    ).toEqual({ status: 'not-measured', reason: 'migration-outcome-unknown' });

    /* Negative controls: count/names mismatch or zero applied migrations are refused. */
    expect(
      ReleaseMigrationsAuditSchema.safeParse({
        status: 'applied',
        count: 1,
        names: ['001_init', '002_index'],
      }).success,
    ).toBe(false);
    expect(
      ReleaseMigrationsAuditSchema.safeParse({
        status: 'applied',
        count: 0,
        names: [],
      }).success,
    ).toBe(false);
    expect(
      ReleaseMigrationsAuditSchema.safeParse({
        status: 'none',
        count: 0,
        names: ['001_init'],
      }).success,
    ).toBe(false);
  });

  test('separates deploy-only clock from full-pipeline clock without double-counting', () => {
    const deployOnly = buildDeployTimingBreakdown({
      stages: [stageTiming('sync', 200), stageTiming('activate', 1500)],
      freshVerificationDurationMs: 800,
      prepareOperations: [],
      gateEvidence: null,
      operatorTiming: {
        preLaunchMs: 500,
        includesSourceGates: false,
        gateMs: null,
        buildMs: null,
        publishMs: 120,
      },
    });
    expect(ReleaseTimingBreakdownSchema.parse(deployOnly)).toEqual({
      scope: 'deploy-only',
      deployMs: 2500,
      gateMs: null,
      buildMs: null,
      publishMs: 120,
      totalMs: 3000,
    });

    const fullPipeline = buildDeployTimingBreakdown({
      stages: [
        stageTiming('prepare', 4000),
        stageTiming('database-gates', 900),
        stageTiming('activate', 1000),
      ],
      freshVerificationDurationMs: 600,
      prepareOperations: [
        { id: 'gate-execution', durationMs: 2100 },
        { id: 'build-execution', durationMs: 1800 },
      ],
      gateEvidence: {
        mode: 'split-executed',
        reason: 'split gates executed',
        sourceGates: ['lint'],
        targetGates: ['integration'],
        databaseGates: ['db-check'],
        provenance: {
          kind: 'direct-operator',
          runId: 'run-1',
          invocationId: '20000000-0000-4000-8000-000000000001',
          executor: 'operator-node',
        },
        sourceDigest: 'a'.repeat(64),
        gatePlanDigest: 'b'.repeat(64),
        runnerSha256: 'c'.repeat(64),
        fallbackReason: null,
      },
      operatorTiming: {
        preLaunchMs: 3500,
        includesSourceGates: true,
        gateMs: 2500,
        buildMs: null,
        publishMs: 300,
      },
    });
    expect(fullPipeline).toEqual({
      scope: 'full-pipeline',
      deployMs: 6500,
      gateMs: 5500,
      buildMs: 1800,
      publishMs: 300,
      totalMs: 10000,
    });
  });
});

describe('automatic closed workItems collection', () => {
  async function initRepo(dir: string) {
    await git(dir, 'init', '--quiet', '-b', 'main');
    await git(dir, 'config', 'user.email', 'test@example.invalid');
    await git(dir, 'config', 'user.name', 'Test Author');
  }

  test('collects closed tasks moved or added under same-repo docs/backlog/done and seals auto-collected V2 intent', async () => {
    const root = await tempRoot('work-items-same-repo-');
    await initRepo(root);
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/app', project: 'example-app' },
      }),
    );
    await mkdir(path.join(root, 'docs/backlog/in-progress'), { recursive: true });
    await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/backlog/done/2026-12-01-older.md'),
      '---\ntitle: Older\nstatus: done\nworkItemId: 11111111-1111-4111-8111-111111111111\n---\n',
    );
    await writeFile(
      path.join(root, 'docs/backlog/in-progress/2026-12-05-moved.md'),
      '---\ntitle: Moved Task\nstatus: in-progress\nid: g6sbl2l2\n---\n',
    );
    await git(root, 'add', '.');
    await git(root, 'commit', '--quiet', '-m', 'initial release');
    const prevSha = await git(root, 'rev-parse', 'HEAD');

    /* Move one task into done/ and add another directly in done/. */
    await rename(
      path.join(root, 'docs/backlog/in-progress/2026-12-05-moved.md'),
      path.join(root, 'docs/backlog/done/2026-12-05-moved.md'),
    );
    await writeFile(
      path.join(root, 'docs/backlog/done/2026-12-05-moved.md'),
      '---\ntitle: Moved Task\nstatus: done\ncompleted: 2026-12-05 12:00 +00:00\nid: g6sbl2l2\n---\n',
    );
    await writeFile(
      path.join(root, 'docs/backlog/done/2026-12-05-added.md'),
      '---\ntitle: Added Task\nstatus: done\ncompleted: 2026-12-05 12:05 +00:00\n---\n',
    );
    await git(root, 'add', '.');
    await git(root, 'commit', '--quiet', '-m', 'close two tasks');
    const nextSha = await git(root, 'rev-parse', 'HEAD');

    const collected = await collectClosedWorkItems({
      repositoryRoot: root,
      sha: nextSha,
      previousSha: prevSha,
      now: new Date('2026-12-05T12:10:00.000Z'),
    });
    expect(collected.status).toBe('collected');
    expect(collected.items.map((item) => item.workItemId)).toEqual([
      '2026-12-05-added',
      'g6sbl2l2',
    ]);
    expect(
      collected.items.every((item) => item.snapshot.revision.startsWith('blob:')),
    ).toBe(true);

    const intent = await collectAutoReleaseIntent({
      repositoryRoot: root,
      sha: nextSha,
      previousSha: prevSha,
      now: new Date('2026-12-05T12:10:00.000Z'),
    });
    expect(intent?.provenance.kind).toBe('auto-collected');
    expect(intent?.workItems.status).toBe('declared');
    expect(ReleaseIntentDeclarationSchema.safeParse(intent).success).toBe(true);

    /* Release with no new closed tasks returns verified status: 'none'. */
    await writeFile(path.join(root, 'README.md'), 'touch\n');
    await git(root, 'add', 'README.md');
    await git(root, 'commit', '--quiet', '-m', 'no tasks closed');
    const thirdSha = await git(root, 'rev-parse', 'HEAD');
    const emptyIntent = await collectAutoReleaseIntent({
      repositoryRoot: root,
      sha: thirdSha,
      previousSha: nextSha,
    });
    expect(emptyIntent?.workItems).toEqual({ status: 'none' });
    expect(emptyIntent?.provenance.kind).toBe('auto-collected');

    /* Negative control: no previousSha stays unavailable (not fabricated 'none'). */
    expect(
      await collectAutoReleaseIntent({
        repositoryRoot: root,
        sha: thirdSha,
        previousSha: null,
      }),
    ).toBeUndefined();
  });

  test('discovers companion -dev backlog via passport and respects upper bound when redeploying an older SHA', async () => {
    const parent = await tempRoot('work-items-companion-');
    const sourceRoot = path.join(parent, 'sample');
    const companionRoot = path.join(parent, 'sample-dev');
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(path.join(companionRoot, 'docs/backlog/done'), { recursive: true });
    await initRepo(sourceRoot);
    await writeFile(
      path.join(sourceRoot, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/sample', project: 'sample' },
      }),
    );
    await writeFile(
      path.join(companionRoot, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/sample-dev', project: 'sample' },
        source: { repositoryId: 'example/sample' },
      }),
    );
    const commitAt = (dateIso: string, message: string) =>
      requireProcess(
        ['git', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message],
        sourceRoot,
        {
          environmentWith: {
            GIT_AUTHOR_DATE: dateIso,
            GIT_COMMITTER_DATE: dateIso,
          },
        },
      );
    await git(sourceRoot, 'add', '.');
    await commitAt('2026-12-05T10:00:30Z', 'v1');
    const v1 = await git(sourceRoot, 'rev-parse', 'HEAD');

    await writeFile(path.join(sourceRoot, 'src.txt'), 'v2\n');
    await git(sourceRoot, 'add', '.');
    await commitAt('2026-12-05T10:30:00Z', 'v2');
    const v2 = await git(sourceRoot, 'rev-parse', 'HEAD');

    await writeFile(path.join(sourceRoot, 'src.txt'), 'v3\n');
    await git(sourceRoot, 'add', '.');
    await commitAt('2026-12-05T12:00:00Z', 'v3');
    const v3 = await git(sourceRoot, 'rev-parse', 'HEAD');

    /* Card closed in v1..v2 window (at 10:00 — minute-floored lower bound matches 10:00:30 commit!). */
    await writeFile(
      path.join(companionRoot, 'docs/backlog/done/2026-12-05-in-window.md'),
      '---\ntitle: In Window\nstatus: done\ncompleted: 2026-12-05 10:00 +00:00\nid: l2j1acf1\n---\n',
    );
    /* Card closed later (11:45 — after v2, inside v2..v3). */
    await writeFile(
      path.join(companionRoot, 'docs/backlog/done/2026-12-05-future.md'),
      '---\ntitle: Future\nstatus: done\ncompleted: 2026-12-05 11:45 +00:00\nid: kcyvgav8\n---\n',
    );
    /* Malformed card is skipped fail-open without aborting valid cards. */
    await writeFile(
      path.join(companionRoot, 'docs/backlog/done/2026-12-05-broken.md'),
      '---\ntitle: [unclosed\n---\n',
    );

    /* Redeploying older v2 (not HEAD=v3) collects ONLY in-window card, never future card! */
    const olderDeploy = await collectClosedWorkItems({
      repositoryRoot: sourceRoot,
      sha: v2,
      previousSha: v1,
      now: new Date('2026-12-05T12:15:00.000Z'),
    });
    expect(olderDeploy.status).toBe('collected');
    expect(olderDeploy.items.map((item) => item.workItemId)).toEqual(['l2j1acf1']);
    expect(olderDeploy.items[0]?.repositoryId).toBe('example/sample-dev');

    /* Releasing HEAD=v3 since v2 collects the 11:45 card cleanly. */
    const latestDeploy = await collectClosedWorkItems({
      repositoryRoot: sourceRoot,
      sha: v3,
      previousSha: v2,
      now: new Date('2026-12-05T12:15:00.000Z'),
    });
    expect(latestDeploy.status).toBe('collected');
    expect(latestDeploy.items.map((item) => item.workItemId)).toEqual(['kcyvgav8']);

    /* More than a release holds: the oldest that another project waits for stays, and what is cut is named. */
    const done = path.join(companionRoot, 'docs/backlog/done');
    const card = (completed: string, asked: string) =>
      `---\ntitle: One of many\nstatus: done\ncompleted: 2026-12-05 ${completed} +00:00\nrequested-by: ${asked}\n---\n`;
    await writeFile(path.join(done, 'z-awaited.md'), card('11:00', 'example/product'));
    await writeFile(path.join(done, 'a-own.md'), card('11:01', 'example/sample'));
    for (let n = 0; n < 63; n += 1)
      await writeFile(path.join(done, `m-${n}.md`), card('11:30', 'somebody'));
    const window = {
      repositoryRoot: sourceRoot,
      sha: v3,
      previousSha: v2,
      now: new Date('2026-12-05T12:15:00.000Z'),
    };
    const crowded = await collectClosedWorkItems(window);
    const names = crowded.items.map((item) => item.workItemId);
    expect(names).toHaveLength(64);
    expect(names).toContain('z-awaited');
    expect(names).toContain('kcyvgav8');
    expect(crowded.omitted).toHaveLength(2);
    expect(crowded.omitted).toContain('example/sample-dev:docs/backlog/done/a-own.md');
    const said: string[] = [];
    await collectAutoReleaseIntent({ ...window, report: (line) => said.push(line) });
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith('the release names 64 of 66 closed tasks; not in it: ');

    /* V2 intent accepts auto-collected; sealing verifies digest integrity. */
    const sealed = sealReleaseIntentDeclaration({
      schemaVersion: 2,
      purpose: { status: 'not-provided' },
      workItems: { status: 'none' },
      provenance: { kind: 'auto-collected', declaredAt: '2026-12-05T12:15:00.000Z' },
      workItemTransitions: { status: 'unknown', reason: 'not-declared' },
    });
    expect(sealed.provenance.kind).toBe('auto-collected');
  });
});

describe('projectLifecycleEventFromAttempt deploy vs rollback observability fields', () => {
  test('projects command, actor, attemptNumber, migrations, timing and rollback metadata accurately', () => {
    const base = {
      schemaVersion: 2,
      releaseContent: {
        status: 'unavailable',
        reason: 'source-not-captured',
      },
      attemptId: '10000000-0000-4000-8000-000000000010',
      invocationId: '20000000-0000-4000-8000-000000000010',
      observation: {
        schemaVersion: 1,
        projectId: 'sample-project',
        deploymentId: 'primary',
        environment: 'production',
      },
      sha: 'a'.repeat(40),
      previousSha: 'b'.repeat(40),
      currentSha: 'a'.repeat(40),
      status: 'verified',
      stage: 'verify',
      startedAt: '2026-12-05T10:00:00.000Z',
      finishedAt: '2026-12-05T10:00:05.000Z',
      transitionAt: '2026-12-05T10:00:05.000Z',
      transitionOrdinal: 4,
      failureCount: 0,
      failureKind: null,
      plan: null,
      gateEvidence: null,
      processActivation: null,
      cleanup: null,
      freshVerification: null,
      recovery: 'not-needed',
      candidateDigest: null,
      candidateReused: false,
      plannedStages: ['sync', 'activate', 'verify'],
      stages: [stageTiming('sync', 300), stageTiming('activate', 1200)],
      logArtifacts: [],
      actor: { kind: 'human', name: 'operator' },
      attemptNumber: 2,
      operatorTiming: {
        preLaunchMs: 500,
        includesSourceGates: false,
        gateMs: null,
        buildMs: null,
        publishMs: 100,
      },
    };

    const deployAttempt = ReleaseAttemptSchema.parse({
      ...base,
      command: 'deploy',
      database: {
        mode: 'executed',
        stageEntered: true,
        pendingDetected: true,
        pendingFingerprint: 'f'.repeat(64),
        migrationsApplied: true,
        seedExecuted: false,
        mutationPossible: true,
        migrations: {
          status: 'applied',
          count: 2,
          names: ['001_init', '002_index'],
        },
      },
    });
    const deployEvent = projectLifecycleEventFromAttempt(deployAttempt);
    expect(deployEvent?.payload.command).toBe('deploy');
    expect(deployEvent?.payload.actor).toEqual({ kind: 'human', name: 'operator' });
    expect(deployEvent?.payload.attemptNumber).toBe(2);
    expect(deployEvent?.payload.migrations).toEqual({
      status: 'applied',
      count: 2,
      names: ['001_init', '002_index'],
    });
    expect(deployEvent?.payload.timing).toEqual({
      scope: 'deploy-only',
      deployMs: 1500,
      gateMs: null,
      buildMs: null,
      publishMs: 100,
      totalMs: 2000,
    });
    expect(deployEvent?.payload.rollback).toBeUndefined();

    const rollbackAttempt = ReleaseAttemptSchema.parse({
      ...base,
      attemptId: '10000000-0000-4000-8000-000000000011',
      command: 'rollback',
      status: 'failed',
      failureCount: 1,
      failureDetail: 'probe failed during rollback',
      attemptNumber: 1,
      database: {
        mode: 'skipped-no-impact',
        stageEntered: false,
        pendingDetected: false,
        pendingFingerprint: null,
        migrationsApplied: false,
        seedExecuted: false,
        mutationPossible: false,
        migrations: {
          status: 'not-applicable',
          reason: 'rollback',
        },
      },
      rollback: {
        retainedAttemptId: '10000000-0000-4000-8000-000000000010',
        verification: {
          status: 'not-run',
        },
      },
    });
    const rollbackEvent = projectLifecycleEventFromAttempt(rollbackAttempt);
    expect(rollbackEvent?.payload.command).toBe('rollback');
    expect(rollbackEvent?.payload.attemptNumber).toBe(1);
    expect(rollbackEvent?.payload.migrations).toEqual({
      status: 'not-applicable',
      reason: 'rollback',
    });
    expect(rollbackEvent?.payload.rollback).toEqual({
      retainedAttemptId: '10000000-0000-4000-8000-000000000010',
      verification: 'not-run',
    });
  });
});
