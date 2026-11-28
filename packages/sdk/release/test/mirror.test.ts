import { describe, expect, test } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import { createReleaseMirror } from '../src/transports/mirror.ts';
import {
  MirrorRecordSchema,
  readMirrorIntents,
  writeMirrorIntent,
} from '../src/transports/mirror-intent.ts';
import { reconcileReleaseMirror, runMirrorSync } from '../src/transports/mirror-sync.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

/**
 * A deployment-in `gh` that records every invocation and answers the deployment
 * create with a fixed id. The mirror must work against exactly the calls this
 * script sees — nothing else reaches GitHub.
 */
async function stubGh(root: string, behaviour: 'ok' | 'fail' | 'no-id'): Promise<string> {
  const callLog = path.join(root, 'gh-calls.jsonl');
  const script = [
    '#!/usr/bin/env bash',
    behaviour === 'fail' ? 'echo "gh: connection refused" >&2; exit 1' : '',
    `printf '%s\\n' "$*" >> ${JSON.stringify(callLog)}`,
    'case "$*" in',
    '  *api*deployments*statuses*) echo "{}" ;;',
    behaviour === 'no-id'
      ? '  *api*deployments*) echo "{}" ;;'
      : '  *api*deployments*) echo \'{"id": 4242}\' ;;',
    '  *run*list*) echo \'[{"url":"https://github.com/o/r/actions/runs/99","displayTitle":"release-watch stale same SHA","createdAt":"2099-01-01T00:00:00Z"},{"url":"https://github.com/o/r/actions/runs/111","displayTitle":"release-watch 11111111-1111-4111-8111-111111111111"},{"url":"https://github.com/o/r/actions/runs/222","displayTitle":"release-watch 22222222-2222-4222-8222-222222222222"}]\' ;;',
    '  *) echo "" ;;',
    'esac',
  ].join('\n');
  const ghPath = path.join(root, 'gh');
  await writeFile(ghPath, script);
  await chmod(ghPath, 0o755);
  return ghPath;
}

async function reconcilerGh(root: string): Promise<string> {
  const calls = path.join(root, 'sync-calls.jsonl');
  const deployment = path.join(root, 'sync-deployment');
  const status = path.join(root, 'sync-status');
  const script = [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
    'case "$*" in',
    `  *'deployments?environment='*) if [ -f ${JSON.stringify(deployment)} ]; then echo '[{"id":5151,"sha":"${'a'.repeat(40)}","created_at":"2026-08-14T00:00:00.000Z","payload":{"devkitAttemptId":"attempt-1"}}]'; else echo '[]'; fi ;;`,
    `  *'deployments/5151/statuses?per_page=1'*) if [ -f ${JSON.stringify(status)} ]; then echo '[{"state":"success"}]'; else echo '[]'; fi ;;`,
    `  *'deployments/5151/statuses'*) touch ${JSON.stringify(status)}; echo '{}' ;;`,
    `  *'deployments'*) touch ${JSON.stringify(deployment)}; echo '{"id":5151}' ;;`,
    "  *) echo '{}' ;;",
    'esac',
  ].join('\n');
  const executable = path.join(root, 'gh-sync');
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  return executable;
}

function mirrorConfig(fixture: Awaited<ReturnType<typeof createLoopbackDeployFixture>>) {
  return {
    ...fixture.config,
    project: {
      ...fixture.config.project,
      mirror: {
        repository: 'example/loopback',
        workflow: 'release-watch.yml',
        environment: 'production',
      },
    },
  };
}

/*
 * There is one protocol now, so a mirrored release is correlated by
 * construction and no configuration selects that. Kept as a named function
 * because the tests below read as statements about the correlated mirror, and
 * a rename to `mirrorConfig` would hide which behaviour they are about.
 */
function mirrorV2Config(
  fixture: Awaited<ReturnType<typeof createLoopbackDeployFixture>>,
): ReleaseDeployConfig {
  return mirrorConfig(fixture);
}

describe('release mirror', () => {
  test('v2 announces before dispatch and signals only proven pre-launch failure', async () => {
    const fixture = await createLoopbackDeployFixture();
    const gh = await stubGh(fixture.root, 'ok');
    const invocationId = '11111111-1111-4111-8111-111111111111';
    const mirror = createReleaseMirror({
      config: mirrorV2Config(fixture),
      active: true,
      gh,
      invocationId,
    });
    mirror.started({ sha: fixture.sha, releaseName: 'v2', plan: loopbackReleasePlan });
    const outcome = await mirror.finish(
      null,
      new ReleaseInvocationFailure('launcher-not-invoked', new Error('artifact failed')),
    );
    expect(outcome).toMatchObject({
      invocationId,
      launchSignal: 'launcher-not-invoked',
      graceMs: 15_000,
      watcherRunUrl: 'https://github.com/o/r/actions/runs/111',
      posted: ['announced', 'watcher-dispatched', 'launch-signaled'],
    });
    const calls = (await readFile(path.join(fixture.root, 'gh-calls.jsonl'), 'utf8'))
      .trim()
      .split('\n');
    expect(calls[0]).toContain('/deployments');
    expect(calls[1]).toContain('/statuses');
    expect(calls[2]).toContain('workflow run release-watch.yml');
    expect(calls[2]).toContain(`invocationId=${invocationId}`);
    expect(calls[2]).toContain('deploymentId=4242');
  });

  test('v2 does not fabricate a production failure after launcher invocation', async () => {
    const fixture = await createLoopbackDeployFixture();
    const gh = await stubGh(fixture.root, 'ok');
    const mirror = createReleaseMirror({
      config: mirrorV2Config(fixture),
      active: true,
      gh,
      invocationId: '22222222-2222-4222-8222-222222222222',
    });
    mirror.started({ sha: fixture.sha, releaseName: 'v2', plan: loopbackReleasePlan });
    const outcome = await mirror.finish(
      null,
      new ReleaseInvocationFailure('ambiguous', new Error('readback lost')),
    );
    expect(outcome.launchSignal).toBeNull();
    expect(outcome.posted).toEqual(['announced', 'watcher-dispatched']);
  });
  test('publishes and clears a durable local intent on the next sync', async () => {
    const fixture = await createLoopbackDeployFixture();
    const config = mirrorConfig(fixture);
    const gh = await reconcilerGh(fixture.root);
    const startedAt = new Date('2026-08-14T00:00:00.000Z');
    const result = failedReleaseResult({
      command: 'deploy',
      sha: fixture.sha,
      transport: 'local',
      startedAt,
      error: new Error('local release failed after prepare'),
      targetBindingStrategy: 'zero-downtime',
    });
    expect(result.serviceAvailability.targetBindingStrategy).toBe('zero-downtime');
    await writeMirrorIntent(config, result);
    expect(await readMirrorIntents(config)).toHaveLength(1);

    const outcome = await runMirrorSync(config, {
      ssh: fixture.executables.ssh,
      gh,
    });
    expect(outcome).toMatchObject({ inspected: 1, created: 1, completed: 1 });
    expect(await readMirrorIntents(config)).toEqual([]);
  });

  test('backfills a terminal attempt once and converges idempotently', async () => {
    const fixture = await createLoopbackDeployFixture();
    const gh = await reconcilerGh(fixture.root);
    const config = mirrorConfig(fixture);
    const record = MirrorRecordSchema.parse({
      schemaVersion: 1,
      id: 'attempt-1',
      sha: 'a'.repeat(40),
      command: 'rollback',
      status: 'succeeded',
      stage: 'complete',
      startedAt: '2026-08-14T00:00:00.000Z',
      finishedAt: '2026-08-14T00:00:01.000Z',
      detail: 'rollback verified',
    });
    expect(await reconcileReleaseMirror({ config, records: [record], gh })).toEqual({
      inspected: 1,
      created: 1,
      completed: 1,
      removedIntents: 0,
    });
    expect(await reconcileReleaseMirror({ config, records: [record], gh })).toEqual({
      inspected: 1,
      created: 0,
      completed: 0,
      removedIntents: 0,
    });
  });

  test('announces, dispatches the watcher and completes from the parsed result', async () => {
    const fixture = await createLoopbackDeployFixture();
    const gh = await stubGh(fixture.root, 'ok');
    const mirror = createReleaseMirror({
      config: mirrorConfig(fixture),
      active: true,
      gh,
      invocationId: '11111111-1111-4111-8111-111111111111',
    });

    mirror.started({
      sha: fixture.sha,
      releaseName: `${fixture.sha.slice(0, 7)} · loopback`,
      plan: loopbackReleasePlan,
    });
    const outcome = await mirror.finish({
      schemaVersion: 4,
      replacedPaths: [],
      invocationIndexFailure: null,
      observationFailure: null,
      observation: null,
      command: 'deploy',
      status: 'succeeded',
      sha: fixture.sha,
      transport: 'direct',
      runId: 'direct-x',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 1000,
      orchestration: [],
      unattributedOrchestration: [],
      plannedStages: [],
      stages: [],
      cleanup: {
        mode: 'completed',
        intentId: null,
        evidenceReference: null,
        retention: null,
        reclaimedUnservedReleases: [],
        inspectedReleases: 0,
        retainedReleases: 0,
        removedReleases: 0,
        interruptedCandidatesRemoved: 0,
        temporaryLinkRemoved: false,
        retainedPrepareCacheEntries: 0,
        removedPrepareCacheEntries: 0,
        removedRunnerDirectories: 0,
        removedStaleBuildStaging: 0,
        removedAttemptLogs: 0,
        removedInvocationPointers: 0,
        removedSnapshotRefs: 0,
        removedDependencyObjects: 0,
        removedDependencyRefs: 0,
        removedDependencyEvidence: 0,
        retainedDependencyObjects: 0,
        releaseInventoryEvidence: [],
        capacityPlan: null,
        capacityResult: null,
        candidates: [],
        operations: [
          { id: 'inventory', durationMs: 0 },
          { id: 'release-removal', durationMs: 0 },
          { id: 'interrupted-candidates', durationMs: 0 },
          { id: 'temporary-link', durationMs: 0 },
          { id: 'prepare-cache', durationMs: 0 },
          { id: 'runtime-state', durationMs: 0 },
        ],
      },
      freshVerification: null,
      verificationOperations: [],
      activationOperations: [],
      plan: loopbackReleasePlan,
      database: null,
      candidate: null,
      processActions: {},
      processDecisions: {},
      processActivation: null,
      releaseIntent: { status: 'not-provided' },
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      publication: null,
      probes: {},
      reportPaths: [],
      slo: null,
      mirror: null,
      snapshot: null,
      workspace: null,
      slowestCommands: [],
      prepareCache: null,
      buildCaches: [],
      failure: null,
    });

    expect(outcome.status).toBe('posted');
    /*
     * Announced first. The removed protocol dispatched and announced
     * afterwards, so a watcher could start before anything on the timeline
     * existed to attach it to; there is one order now and it is this one.
     */
    expect(outcome.posted).toEqual(['announced', 'watcher-dispatched', 'completed']);
    expect(outcome.deploymentId).toBe(4242);
    /*
     * Run 111, not 99. The stub offers a stale run for the same SHA — its own
     * title says so — and the removed protocol had nothing but the SHA to match
     * on, so it attributed that stale run to this release. Correlation is
     * unconditional now, and the run that answers is the one this invocation
     * dispatched. Deleting the compatibility branch removed a wrong answer, not
     * only some code.
     */
    expect(outcome.watcherRunUrl).toBe('https://github.com/o/r/actions/runs/111');
    const calls = await readFile(path.join(fixture.root, 'gh-calls.jsonl'), 'utf8');
    expect(calls).toContain('workflow run release-watch.yml');
    expect(calls).toContain(`sha=${fixture.sha}`);
    expect(calls).toContain('repos/example/loopback/deployments');
  });

  test('a dark mirror is data, never a failed or slowed release', async () => {
    const fixture = await createLoopbackDeployFixture();
    const gh = await stubGh(fixture.root, 'fail');
    const mirror = createReleaseMirror({
      config: mirrorConfig(fixture),
      active: true,
      gh,
      invocationId: '11111111-1111-4111-8111-111111111111',
    });

    mirror.started({
      sha: fixture.sha,
      releaseName: 'x',
      plan: loopbackReleasePlan,
    });
    const outcome = await mirror.finish(null, new Error('release died'));

    expect(outcome.status).toBe('failed');
    expect(outcome.posted).toEqual([]);
    expect(outcome.failure).toContain('watcher-dispatched');
  });

  test('a release that never announced is skipped, not failed', async () => {
    const fixture = await createLoopbackDeployFixture();
    const gh = await stubGh(fixture.root, 'ok');
    const mirror = createReleaseMirror({
      config: mirrorConfig(fixture),
      active: true,
      gh,
      invocationId: '11111111-1111-4111-8111-111111111111',
    });

    /* started() never fires: a no-op plan, or a failure before the plan. */
    const outcome = await mirror.finish(null, new Error('failed before plan seal'));

    expect(outcome.status).toBe('skipped');
    expect(outcome.posted).toEqual([]);
    expect(outcome.failure).toBeNull();
    expect(outcome.deploymentId).toBeNull();
    expect(
      await Bun.file(path.join(fixture.root, 'gh-calls.jsonl')).exists(),
    ).toBeFalse();
  });

  test('an unexpected deployment body yields no id and no status post', async () => {
    const fixture = await createLoopbackDeployFixture();
    const gh = await stubGh(fixture.root, 'no-id');
    const mirror = createReleaseMirror({
      config: mirrorConfig(fixture),
      active: true,
      gh,
      invocationId: '11111111-1111-4111-8111-111111111111',
    });

    mirror.started({ sha: fixture.sha, releaseName: 'x', plan: loopbackReleasePlan });
    const outcome = await mirror.finish(null, new Error('release died'));

    expect(outcome.deploymentId).toBeNull();
    expect(outcome.posted).toEqual(['announced', 'watcher-dispatched']);
    const calls = await readFile(path.join(fixture.root, 'gh-calls.jsonl'), 'utf8');
    expect(calls).not.toContain('/statuses');
    // Random mkdtemp suffixes in fixture.root can spell "NaN" (e.g. M4cNaN); check the call arguments, not the scratch path.
    expect(calls.replaceAll(fixture.root, '<root>')).not.toContain('NaN');
  });

  test('no declaration or inactive invocation yields an inert mirror', async () => {
    const fixture = await createLoopbackDeployFixture();
    const undeclared = createReleaseMirror({ config: fixture.config, active: true });
    const inactive = createReleaseMirror({
      config: mirrorConfig(fixture),
      active: false,
      invocationId: '11111111-1111-4111-8111-111111111111',
    });

    for (const mirror of [undeclared, inactive]) {
      mirror.started({ sha: fixture.sha, releaseName: 'x', plan: loopbackReleasePlan });
      const outcome = await mirror.finish(null);
      expect(outcome.status).toBe('skipped');
      expect(outcome.posted).toEqual([]);
    }
  });
});
