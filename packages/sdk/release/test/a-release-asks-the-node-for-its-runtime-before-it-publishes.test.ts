import { expect, test } from 'bun:test';
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { createBunRuntimeAdapter } from '../src/adapters/bun-runtime.ts';
import {
  defineReleaseDeployConfig,
  type ReleaseDeployConfig,
} from '../src/contract/deploy-config.ts';
import { prepareDeploymentCandidate } from '../src/deployment/candidate.ts';
import { deployProject, prewarmProject } from '../src/runner/auto-deploy.ts';
import { type DeployRequest, DeployRequestSchema } from '../src/transports/schemas.ts';
import { recordSourceGateProof } from '../src/transports/source-gate-proof.ts';
import { assertTargetRuntime } from '../src/transports/target-runtime.ts';
import { attestGate, declareGate } from './fixtures/attested-gate.ts';
import { configureCalendarCandidateFixture } from './fixtures/calendar-candidate.ts';
import {
  createLoopbackDeployFixture,
  type LoopbackDeployFixture,
} from './fixtures/loopback-host.ts';

/*
 * A project that raised `packageManager` before the node's Bun was upgraded learned it from the
 * node's own preflight, `Bun version drift`, after the commit was on origin and the candidate
 * was on its way. The release now asks the node first, through the shell its launcher runs in,
 * and refuses before it publishes, names or sends anything.
 */

const bun = createBunRuntimeAdapter({
  packageFile: 'package.json',
  lockfile: 'bun.lock',
});

/** The fixture's project, now declaring the exact Bun of its commit. */
async function declaringBun(
  host: LoopbackDeployFixture,
  version: string,
): Promise<{ config: ReleaseDeployConfig; sha: string }> {
  const manifestFile = path.join(host.projectRoot, 'package.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(
    manifestFile,
    `${JSON.stringify({ ...manifest, packageManager: `bun@${version}` }, null, 2)}\n`,
  );
  await git(host.projectRoot, 'add', 'package.json');
  await git(host.projectRoot, 'commit', '--quiet', '-m', `Declare bun@${version}`);
  await git(host.projectRoot, 'push', '--quiet', 'origin', 'main');
  return {
    config: {
      ...host.config,
      project: {
        ...host.config.project,
        runtime: { ...host.config.project.runtime, node: bun.node },
      },
    },
    sha: await git(host.projectRoot, 'rev-parse', 'HEAD'),
  };
}

/** The node's ssh, recording each call; a `bun --version` is answered with `answer`. */
async function nodeSsh(
  host: LoopbackDeployFixture,
  answer: { version: string } | { exit: number },
): Promise<{ ssh: string; calls: () => Promise<string[]> }> {
  const calls = path.join(host.root, `ssh-calls-${crypto.randomUUID()}`);
  const ssh = path.join(host.root, `node-ssh-${crypto.randomUUID()}`);
  const reply =
    'version' in answer
      ? `echo ${JSON.stringify(answer.version)}; exit 0`
      : `echo 'bun: command not found' >&2; exit ${answer.exit}`;
  await writeFile(
    ssh,
    `#!/usr/bin/env bash
# The remote command is the last argument, after the options and the host.
printf '%s\\n' "\${!#}" >> ${JSON.stringify(calls)}
if [ "\${!#}" = "'bun' '--version'" ] || [ "\${!#}" = "bun --version" ]; then ${reply}; fi
exec ${JSON.stringify(host.executables.ssh)} "$@"
`,
  );
  await chmod(ssh, 0o755);
  return {
    ssh,
    calls: async () =>
      (await Bun.file(calls).exists())
        ? (await readFile(calls, 'utf8')).trim().split('\n')
        : [],
  };
}

async function stagingOf(pid: number): Promise<string[]> {
  return (await readdir('/tmp')).filter((name) =>
    name.startsWith(`stitchdevkit-release-${pid}-`),
  );
}

test("the node is asked the commit's runtime, and a different answer is refused with both versions", async () => {
  const host = await createLoopbackDeployFixture({ supervisedProcesses: false });
  const { config, sha } = await declaringBun(host, Bun.version);

  const same = await nodeSsh(host, { version: Bun.version });
  await assertTargetRuntime({ config, mode: 'direct', sha, ssh: same.ssh });
  expect(await same.calls()).toEqual([`'bun' '--version'`]);

  const older = await nodeSsh(host, { version: '1.0.0' });
  await expect(
    assertTargetRuntime({ config, mode: 'direct', sha, ssh: older.ssh }),
  ).rejects.toThrow(
    `release-node-runtime-drift: ${config.project.sshHost} runs loopback-runtime 1.0.0, and ${sha.slice(0, 12)} declares loopback-runtime ${Bun.version}. Install Bun ${Bun.version}`,
  );

  const without = await nodeSsh(host, { exit: 127 });
  await expect(
    assertTargetRuntime({ config, mode: 'direct', sha, ssh: without.ssh }),
  ).rejects.toThrow('does not answer `bun --version` (exit 127: bun: command not found)');
}, 120_000);

test('a local release asks this node, and reads the declaration of the commit it releases', async () => {
  const host = await createLoopbackDeployFixture({ supervisedProcesses: false });
  const current = await declaringBun(host, Bun.version);
  await assertTargetRuntime({ config: current.config, mode: 'local', sha: current.sha });

  const raised = await declaringBun(host, '99.0.0');
  await expect(
    assertTargetRuntime({ config: raised.config, mode: 'local', sha: raised.sha }),
  ).rejects.toThrow(
    `release-node-runtime-drift: this node runs loopback-runtime ${Bun.version}, and ${raised.sha.slice(0, 12)} declares loopback-runtime 99.0.0`,
  );
  /* The commit decides, not the working tree: the earlier commit is still the node's Bun. */
  await assertTargetRuntime({ config: raised.config, mode: 'local', sha: current.sha });
}, 120_000);

test('a deploy and a prewarm refuse before publishing or staging anything; the same node with the right Bun releases', async () => {
  const host = await createLoopbackDeployFixture({ supervisedProcesses: false });
  const { config } = await declaringBun(host, Bun.version);
  /* A commit origin does not hold yet: the release would publish it. */
  await writeFile(path.join(host.projectRoot, 'notes.txt'), 'unpublished\n');
  await git(host.projectRoot, 'add', 'notes.txt');
  await git(host.projectRoot, 'commit', '--quiet', '-m', 'An unpublished commit');
  const originBefore = await git(host.projectRoot, 'ls-remote', 'origin');
  const stagingBefore = await stagingOf(process.pid);
  const request: DeployRequest = {
    mode: 'direct',
    forceFull: false,
    dirty: false,
    repairHistory: false,
    json: false,
  };

  const older = await nodeSsh(host, { version: '1.0.0' });
  await expect(
    deployProject(config, request, { ...host.executables, ssh: older.ssh }),
  ).rejects.toThrow('release-node-runtime-drift');
  await expect(
    prewarmProject(config, { forceFull: false }, { ...host.executables, ssh: older.ssh }),
  ).rejects.toThrow('release-node-runtime-drift');
  expect(await git(host.projectRoot, 'ls-remote', 'origin')).toBe(originBefore);
  expect(await stagingOf(process.pid)).toEqual(stagingBefore);
  /* The node was asked its Bun and nothing else: no staging, no launcher. */
  expect(
    (await older.calls()).filter(
      (call) =>
        call.includes("'launcher-staging'") || call.includes('release-launcher.sh'),
    ),
  ).toEqual([]);

  /* The control: the same release on a node that answers the commit's Bun goes through. */
  const same = await nodeSsh(host, { version: Bun.version });
  const result = await deployProject(config, request, {
    ...host.executables,
    ssh: same.ssh,
  });
  expect(result.status).toBe('succeeded');
  expect(await git(host.projectRoot, 'ls-remote', 'origin')).not.toBe(originBefore);
  /* Asked before the first byte is staged on the node. */
  const calls = await same.calls();
  const asked = calls.indexOf(`'bun' '--version'`);
  const staged = calls.findIndex((call) => call.includes("'launcher-staging'"));
  expect(asked).toBeGreaterThanOrEqual(0);
  expect(staged).toBeGreaterThan(asked);
}, 300_000);

test('a version is not named for a commit whose runtime the node does not run', async () => {
  const host = await createLoopbackDeployFixture();
  await configureCalendarCandidateFixture(host);
  await declareGate(host.projectRoot);
  const manifestFile = path.join(host.projectRoot, 'package.json');
  const declare = async (version: string) => {
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    await writeFile(
      manifestFile,
      `${JSON.stringify({ ...manifest, packageManager: `bun@${version}` }, null, 2)}\n`,
    );
  };
  await declare('99.0.0');
  await git(
    host.projectRoot,
    'add',
    'scripts/project.ts',
    'package.json',
    'CHANGELOG.md',
    '.devkit/gate.json',
    '.gitignore',
  );
  await git(host.projectRoot, 'commit', '--quiet', '-m', 'Declare the calendar release');
  await git(host.projectRoot, 'tag', '-a', 'v2026.09.24.1', '-m', 'Initial release');
  await attestGate(host.projectRoot);
  const { project } = await loadOnDemand(
    () => import(path.join(host.projectRoot, 'scripts/project.ts')),
  );
  const config = defineReleaseDeployConfig({
    ...host.config,
    project: host.bind({ ...project, runtime: { ...project.runtime, node: bun.node } }),
  });
  const request = DeployRequestSchema.parse({
    mode: 'local',
    components: ['backend', 'web'],
  });
  const naming = async () => ({
    head: await git(host.projectRoot, 'rev-parse', 'HEAD'),
    tags: await git(host.projectRoot, 'tag', '--list'),
    status: await git(host.projectRoot, 'status', '--porcelain'),
  });
  const before = await naming();
  await expect(prepareDeploymentCandidate(config, request)).rejects.toThrow(
    `release-node-runtime-drift: this node runs loopback-runtime ${Bun.version}`,
  );
  expect(await naming()).toEqual(before);

  /* The control: the commit that declares the node's Bun is named. */
  await declare(Bun.version);
  const changelog = path.join(host.projectRoot, 'CHANGELOG.md');
  await writeFile(
    changelog,
    (await readFile(changelog, 'utf8')).replace(
      '# Changelog\n\n',
      '# Changelog\n\n## Unreleased\n\nRuns on the Bun of the node.\n\n',
    ),
  );
  await git(host.projectRoot, 'commit', '--quiet', '-am', 'Declare the Bun of the node');
  await attestGate(host.projectRoot);
  const { operatorStateRoot } = host;
  await recordSourceGateProof({
    stateRoot: operatorStateRoot,
    project: config.project,
    repositoryRoot: host.projectRoot,
    sha: await git(host.projectRoot, 'rev-parse', 'HEAD'),
    gates: ['service-gate'],
    fromScratch: true,
    runId: 'release-check-1',
  });
  const named = await prepareDeploymentCandidate(
    { ...config, operatorStateRoot },
    request,
  );
  expect(named.status).toBe('bumped');
  /* The green run of the source stands for the commit that differs from it by the version alone. */
  const tree = await git(host.projectRoot, 'rev-parse', `${named.sha}^{tree}`);
  expect(
    await Bun.file(
      path.join(operatorStateRoot, 'source-gate-proofs', `${tree}.json`),
    ).json(),
  ).toMatchObject({ tree, runId: 'release-check-1', beforeVersion: named.version });
}, 300_000);
