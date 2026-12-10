import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';
import {
  createLoopbackDeployFixture,
  type LoopbackDeployFixture,
} from './fixtures/loopback-host.ts';

/**
 * `deploy --direct` as an operator runs it: a process of its own, started in the checkout, that
 * finds `ssh` and `scp` on PATH. The fixture's are the loopback ones, so the node is this machine.
 */
async function deployFromTheCheckout(
  fixture: LoopbackDeployFixture,
  invocationId: string,
  options: readonly string[] = [],
) {
  const resultFile = path.join(fixture.root, `${invocationId}.result.json`);
  const childFile = path.join(fixture.root, `${invocationId}.deploy.ts`);
  await writeFile(
    childFile,
    `
import { project } from ${JSON.stringify(path.join(fixture.projectRoot, 'scripts/project.ts'))};
import { runDeployCli } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/runner/deploy.ts'))};
import { bindReleaseProject, reachableReleaseProject } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/contract/project.ts'))};
await runDeployCli(
  {
    project: reachableReleaseProject(bindReleaseProject(project, ${JSON.stringify(fixture.node.facts)}), ${JSON.stringify(fixture.node.sshHost)}),
    projectRoot: ${JSON.stringify(fixture.projectRoot)},
    artifactRoot: ${JSON.stringify(fixture.artifactRoot)},
    runnerEntrypoint: ${JSON.stringify(fixture.config.runnerEntrypoint)},
    componentGraph: ${JSON.stringify(fixture.config.componentGraph)},
  },
  ['--direct', '--json', ...${JSON.stringify(options)}, '--invocation-id', ${JSON.stringify(invocationId)}, '--result-file', ${JSON.stringify(resultFile)}],
);
`,
  );
  const child = await runProcess([process.execPath, childFile], fixture.projectRoot, {
    timeoutMs: 240_000,
    environmentWith: { PATH: `${path.dirname(fixture.executables.ssh)}:${Bun.env.PATH}` },
  });
  if (!(await Bun.file(resultFile).exists()))
    throw new Error(`the deploy wrote no result: ${child.stderr || child.stdout}`);
  return {
    child,
    result: ReleaseCommandResultSchema.parse(await Bun.file(resultFile).json()),
  };
}

async function journalOf(fixture: LoopbackDeployFixture) {
  const page = await readObservationJournal({
    runtimeRoot: fixture.runtimeRoot,
    limit: 500,
  });
  if (page.status !== 'ok') throw new Error(`journal unreadable: ${page.status}`);
  return page.records;
}

describe('a release refused before production', () => {
  test('is recorded in the journal of its deployment, once, beside the releases the node ran', async () => {
    const fixture = await createLoopbackDeployFixture({
      observed: true,
      supervisedProcesses: true,
      refuseGateWhen: 'scripts/refuse-gate',
    });
    const released = randomUUID();
    const first = await deployFromTheCheckout(fixture, released);
    expect(first.child.exitCode, first.child.stderr).toBe(0);
    expect(first.result.status).toBe('succeeded');

    await writeFile(path.join(fixture.projectRoot, 'scripts/refuse-gate'), 'refuse\n');
    await git(fixture.projectRoot, 'add', 'scripts/refuse-gate');
    await commit(fixture.projectRoot, 'a tree the gate refuses');
    await git(fixture.projectRoot, 'push', 'origin', 'main');
    const refusedSha = await git(fixture.projectRoot, 'rev-parse', 'HEAD');
    const refused = randomUUID();
    const second = await deployFromTheCheckout(fixture, refused);
    expect(second.child.exitCode, second.child.stderr).toBe(1);
    expect(second.result.status).toBe('failed');

    const records = await journalOf(fixture);
    /* Positive control: the release the node ran is in the journal under its attempt. */
    const ofTheRelease = records.filter((record) => record.invocationId === released);
    expect(ofTheRelease.length).toBeGreaterThan(0);
    expect(ofTheRelease.every((record) => record.attemptId !== null)).toBe(true);
    const ofTheRefusal = records.filter((record) => record.invocationId === refused);
    expect(
      ofTheRefusal,
      `${JSON.stringify(second.result.journalRecord)}\n${second.child.stderr}`,
    ).toHaveLength(1);
    expect(ofTheRefusal[0]).toMatchObject({
      eventType: 'release.lifecycle/v1',
      attemptId: null,
      sha: refusedSha,
      occurredAt: second.result.finishedAt,
      observation: {
        projectId: 'loopback',
        deploymentId: 'primary',
        environment: 'production',
      },
      payload: {
        phase: 'operator',
        state: 'failed',
        productionStage: null,
        processActivation: null,
        recovery: null,
        operatorOutcome: {
          kind: 'attempt.finished',
          invocationId: refused,
          outcome: 'refused-before-production',
          productionTouched: false,
          stoppedAt: { phase: 'local', gate: 'service-gate' },
          failure: { code: 'gate-failed' },
          nextAction: 'fix-and-retry',
        },
      },
    });
    /* The gate's output stays on the operator's machine: the journal names the refusal, not a file there. */
    const recorded = ReleaseLifecycleEventSchema.parse(ofTheRefusal[0]);
    expect(recorded.payload.operatorOutcome?.failure).not.toHaveProperty('output');
    expect(second.result.journalRecord).toEqual({
      status: 'delivered',
      detail: ofTheRefusal[0]?.cursor ?? null,
    });
    /* A release refused before production says so in the journal and nowhere claims the node ran it. */
    expect(
      records.filter((record) => record.invocationId === refused && record.attemptId),
    ).toEqual([]);
  }, 480_000);
});
