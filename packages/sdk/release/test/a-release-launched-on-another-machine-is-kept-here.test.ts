import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commit, git } from '../../../../test/fixtures/git.ts';
import {
  collectProcess,
  requireProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { assignNodeIdentity } from '../src/host-apps/node-identity.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readNodeRelease, readNodeReleases } from '../src/release-history/read.ts';
import { releaseHistoryRootOf } from '../src/release-history/store.ts';
import type { SettledReleases } from '../src/transports/launched-release.ts';
import {
  createLoopbackDeployFixture,
  type LoopbackDeployFixture,
} from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

const historyOf = (targetRoot: string): string =>
  releaseHistoryRootOf(hostAppsPlatformPaths({ targetRoot }).observationStateRoot);

const named = (targetRoot: string, nodeId: string) =>
  assignNodeIdentity({
    stateRoot: hostAppsPlatformPaths({ targetRoot }).stateRoot,
    requestedNodeId: nodeId,
    version: '0.1.0',
  });

interface Machines {
  readonly fixture: LoopbackDeployFixture;
  /** The history of the machine the releases are launched from, and the one of the machine they are made on. */
  readonly here: string;
  readonly there: string;
  /** While this file exists, the launching machine cannot reach the other one. */
  readonly linkDown: string;
  launch(invocationId: string, ...args: string[]): ReturnType<typeof spawnDeploy>;
  settle(): Promise<SettledReleases>;
}

const spawnDeploy = (script: string, cwd: string, env: Record<string, string>) =>
  spawnUnderTest([process.execPath, '-e', script], {
    cwd,
    env: { ...Bun.env, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

/** Two machines in one: the loopback node, and beside it one that launches releases onto it over ssh. */
async function twoMachines(
  input: Parameters<typeof createLoopbackDeployFixture>[0] = {},
): Promise<Machines> {
  const fixture = await createLoopbackDeployFixture({
    observed: true,
    supervisedProcesses: true,
    ...input,
  });
  const launcher = await tempRoot('release-launcher-machine-');
  await Promise.all([
    named(launcher, 'workstation'),
    named(fixture.nodeRoot, 'server-1'),
  ]);
  const linkDown = path.join(launcher, 'link-down');
  const bin = path.join(launcher, 'bin');
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'ssh'),
    `#!/bin/sh\n[ -e ${JSON.stringify(linkDown)} ] && { echo 'ssh: connect to host: No route to host' >&2; exit 255; }\nexec ${JSON.stringify(fixture.executables.ssh)} "$@"\n`,
  );
  await chmod(path.join(bin, 'ssh'), 0o755);
  const from = (name: string) =>
    JSON.stringify(path.resolve(import.meta.dir, '../src', name));
  const environment = {
    PATH: `${bin}:${path.dirname(fixture.executables.ssh)}:${Bun.env.PATH}`,
    DEVKIT_NODE_ROOT: launcher,
  };
  return {
    fixture,
    here: historyOf(launcher),
    there: historyOf(fixture.nodeRoot),
    linkDown,
    launch(invocationId, ...args) {
      const script = `
import { project } from ${JSON.stringify(path.join(fixture.projectRoot, 'scripts/project.ts'))};
import { runDeployCli } from ${from('runner/deploy.ts')};
import { bindReleaseProject, reachableReleaseProject } from ${from('contract/project.ts')};
await runDeployCli(
  {
    project: reachableReleaseProject(bindReleaseProject(project, ${JSON.stringify(fixture.node.facts)}), ${JSON.stringify(fixture.node.sshHost)}),
    projectRoot: ${JSON.stringify(fixture.projectRoot)},
    artifactRoot: ${JSON.stringify(fixture.artifactRoot)},
    runnerEntrypoint: ${JSON.stringify(fixture.config.runnerEntrypoint)},
    componentGraph: ${JSON.stringify(fixture.config.componentGraph)},
  },
  [...${JSON.stringify(args)}, '--json', '--invocation-id', ${JSON.stringify(invocationId)}],
);
`;
      return spawnDeploy(script, fixture.projectRoot, environment);
    },
    settle: async () => {
      const answer = await requireProcess(
        [
          process.execPath,
          '-e',
          `import { settleOpenReleases } from ${from('release-history/settle.ts')}; console.log(JSON.stringify(await settleOpenReleases({ all: true })))`,
        ],
        launcher,
        { environmentWith: environment },
      );
      return JSON.parse(answer);
    },
  };
}

/** The one release of a number in a history, as the list of that machine shows it. */
async function listed(
  root: string,
  id: string,
  question: { allNodes?: boolean; copies?: boolean } = { copies: true },
) {
  const { releases } = await readNodeReleases({ ...question, limit: 100 }, root);
  const found = releases.filter((release) => release.id === id);
  if (found.length > 1) throw new Error(`${id} is listed ${found.length} times`);
  return found[0] ?? null;
}

/** What a record says of the release. */
async function toldBy(root: string, id: string) {
  const [release] = await readNodeRelease(id, root);
  if (release === undefined) throw new Error(`${id} is in no record of ${root}`);
  return release;
}

/** Everything the main record says stands in the copy; what it leaves unsaid the copy may still know. */
async function expectSaidAlike(here: string, there: string, id: string) {
  const main = await toldBy(there, id);
  const said = Object.entries(main).filter(([, value]) => value !== null);
  expect(said.length).toBeGreaterThan(12);
  expect(await toldBy(here, id)).toMatchObject(Object.fromEntries(said));
}

const COPY = { node: 'server-1', copy: { launchedFrom: 'workstation', lostAt: null } };

describe('a release launched on another machine', () => {
  test('is listed here under its number while it runs and when it ended: verified, refused and rolled back', async () => {
    const machines = await twoMachines({ refuseGateWhen: 'scripts/refuse-gate' });
    const { fixture, here, there } = machines;
    const first = randomUUID();
    const running = machines.launch(first, '--direct');
    const seen: string[] = [];
    await until(
      async () => {
        const release = await listed(here, first);
        if (release !== null && seen.length === 0) {
          expect(release).toMatchObject({
            outcome: 'running',
            ...COPY,
            sha: fixture.sha,
          });
          seen.push('running');
        }
        return release !== null;
      },
      60_000,
      'the copy of a release that is running',
    );
    const done = await collectProcess(running);
    expect(done.exitCode, done.stderr).toBe(0);
    expect(seen).toEqual(['running']);
    expect(await listed(here, first)).toMatchObject({ outcome: 'verified', ...COPY });
    expect(await listed(here, first, { allNodes: true })).toMatchObject({ id: first });
    await expectSaidAlike(here, there, first);
    /* The machine it was made on keeps its own record, and no copy of it. */
    const main = await listed(there, first);
    expect(main).toMatchObject({ outcome: 'verified', node: null });
    expect(main).not.toHaveProperty('copy');

    await writeFile(path.join(fixture.projectRoot, 'scripts/refuse-gate'), 'refuse\n');
    await git(fixture.projectRoot, 'add', 'scripts/refuse-gate');
    await commit(fixture.projectRoot, 'a tree the gate refuses');
    await git(fixture.projectRoot, 'push', 'origin', 'main');
    const refused = randomUUID();
    const second = await collectProcess(machines.launch(refused, '--direct'));
    expect(second.exitCode, second.stderr).toBe(1);
    expect(await listed(here, refused)).toMatchObject({ outcome: 'failed', ...COPY });
    await expectSaidAlike(here, there, refused);
    expect((await toldBy(here, refused)).reason).toContain('gate-failed');

    await git(fixture.projectRoot, 'rm', 'scripts/refuse-gate');
    await commit(fixture.projectRoot, 'a tree the gate takes');
    await git(fixture.projectRoot, 'push', 'origin', 'main');
    const third = randomUUID();
    const next = await collectProcess(machines.launch(third, '--direct'));
    expect(next.exitCode, next.stderr).toBe(0);
    const back = randomUUID();
    const rollback = await collectProcess(
      machines.launch(back, '--rollback', fixture.sha),
    );
    expect(await listed(here, back), rollback.stderr).toMatchObject({
      command: 'rollback',
      sha: fixture.sha,
      ...COPY,
    });
    await expectSaidAlike(here, there, back);
    expect(await machines.settle()).toMatchObject({ open: 0 });
  }, 480_000);

  test('whose link broke stays here as unknown, and says what its machine says once that one answers', async () => {
    const machines = await twoMachines();
    const { here, there, linkDown } = machines;
    const id = randomUUID();
    const child = machines.launch(id, '--direct');
    await until(
      async () =>
        (await listed(there, id)) !== null || (await stageOf(here, id)) !== null,
      120_000,
      'the release reached the other machine',
    );
    await writeFile(linkDown, '');
    await stopProcessGroup(child);
    await child.exited;

    expect(await machines.settle()).toMatchObject({
      open: 1,
      settled: 0,
      unanswered: [{ id, node: 'server-1' }],
    });
    const lost = await listed(here, id);
    expect(lost).toMatchObject({
      outcome: 'unknown',
      finishedAt: null,
      node: 'server-1',
      copy: { lostAt: expect.any(String) },
    });
    expect(
      (await readNodeReleases({ copies: true, outcomes: ['unknown'] }, here)).total,
    ).toBe(1);

    await rm(linkDown);
    await until(
      async () => (await machines.settle()).open === 0,
      120_000,
      'the other machine said how the release ended',
    );
    expect(await listed(here, id)).toMatchObject({ outcome: 'verified', ...COPY });
    await expectSaidAlike(here, there, id);
  }, 480_000);
});

async function stageOf(root: string, id: string): Promise<string | null> {
  return (await listed(root, id))?.stage ?? null;
}
