import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deployProject } from '../src/runner/auto-deploy.ts';
import { runDeployCli } from '../src/runner/deploy.ts';
import type { DeployRequest } from '../src/transports/schemas.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

describe('deploy orchestrator against a loopback host', () => {
  /*
   * The entry point a consumer actually calls. Everything below it was already
   * covered; this is the layer that reads which SHA production serves, chooses
   * a plan from the component graph and decides whether there is anything to
   * do — and it could not run against a deployment-in host until the ssh it uses for
   * that first question became injectable.
   */
  test('releases once, then reports no-op for the same commit', async () => {
    const host = await createLoopbackDeployFixture({ supervisedProcesses: true });
    const request: DeployRequest = {
      mode: 'direct',
      forceFull: false,
      dirty: false,
      repairHistory: false,
      json: false,
    };

    const released = await deployProject(host.config, request, host.executables);
    expect(released).toMatchObject({
      command: 'deploy',
      status: 'succeeded',
      sha: host.sha,
      transport: 'direct',
    });
    expect(released.plan).toMatchObject({ kind: 'full' });
    expect(released.orchestration.map((entry) => entry.id)).toEqual([
      'repository',
      'plan',
      'publish',
      'artifact',
      'transport',
      'evidence-read',
    ]);

    /*
     * Production now serves this commit. A second call must recognise that and
     * cost nothing: no artifact, no transfer, no lifecycle — the difference
     * between an idempotent deploy and one that redeploys whatever it is given.
     */
    const repeated = await deployProject(host.config, request, host.executables);
    expect(repeated).toMatchObject({
      command: 'no-op',
      status: 'no-op',
      sha: host.sha,
      runId: null,
    });
    expect(repeated.stages).toEqual([]);
    expect(repeated.orchestration.map((entry) => entry.id)).toEqual([
      'repository',
      'plan',
    ]);
  }, 300_000);

  test('returns one terminal CLI result and keeps observer failure fail-open', async () => {
    const host = await createLoopbackDeployFixture({ supervisedProcesses: true });
    const observed: string[] = [];
    const released = await runDeployCli(host.config, ['--local', '--json'], {
      terminal(result) {
        observed.push(`${result.command}:${result.status}`);
      },
    });
    expect(released).toMatchObject({ command: 'deploy', status: 'succeeded' });
    expect(released?.processActivation).toMatchObject({
      actions: { 'service-api': 'reconcile' },
    });
    expect(observed).toEqual(['deploy:succeeded']);

    const repeated = await runDeployCli(host.config, ['--local', '--json'], {
      terminal() {
        throw new Error('fixture outbox unavailable');
      },
    });
    expect(repeated).toMatchObject({ command: 'no-op', status: 'no-op' });

    await writeFile(path.join(host.projectRoot, 'uncommitted.txt'), 'dirty\n');
    const failedObserved: string[] = [];
    const invocationId = '891c2d7a-6382-4b3d-ae54-20ea4740eb91';
    const failed = await runDeployCli(
      host.config,
      ['--local', '--json', '--invocation-id', invocationId],
      {
        terminal(result) {
          failedObserved.push(`${result.invocationId}:${result.status}`);
        },
      },
    );
    expect(failed).toMatchObject({
      command: 'deploy',
      status: 'failed',
      invocationId,
      processActivation: null,
    });
    expect(failedObserved).toEqual([`${invocationId}:failed`]);
    process.exitCode = 0;
  }, 300_000);
});
