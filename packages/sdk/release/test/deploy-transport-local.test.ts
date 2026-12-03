import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { executeReleaseGates } from '../src/plan/gate-execution.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { deployProject, resolveRequestedPlan } from '../src/runner/auto-deploy.ts';
import { DeployRequestSchema } from '../src/transports/schemas.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

describe('local deploy transport against a loopback host', () => {
  /*
   * Local is the same lifecycle with the network taken out, and it has to stage
   * the same way: the launcher refuses to run from the project's own artifact
   * directory, so a transport that launched in place would be rejected on every
   * consumer whose artifacts live inside the repository. `ssh` and `scp` point
   * at paths that do not exist, which turns any accidental use into a failure
   * rather than a quiet success.
   */
  test('runs the same lifecycle from an ephemeral staging root', async () => {
    /*
     * The staging roots are named for the process, and a test worker runs many files in turn: a root
     * another file of this worker left is not this deploy's, so only the roots that appear are judged.
     */
    const stagingRoots = async () =>
      (await readdir('/tmp')).filter((entry) =>
        new RegExp(`^stitchdevkit-release-${process.pid}-\\d+$`).test(entry),
      );
    const stagedBefore = new Set(await stagingRoots());
    const host = await createLoopbackDeployFixture();
    const result = await executeDeployTransport({
      config: host.config,
      sha: host.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'local',
      startedAt: new Date(),
      orchestration: [],
      executables: {
        ...host.executables,
        ssh: path.join(host.root, 'bin', 'absent-ssh'),
        scp: path.join(host.root, 'bin', 'absent-scp'),
      },
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      transport: 'local',
      runId: `local-${host.sha}`,
    });
    expect(result.freshVerification?.sha).toBe(host.sha);
    expect(result.orchestration.map((entry) => entry.id)).toEqual([
      'publish',
      'artifact',
      'transport',
      'evidence-read',
    ]);
    expect(await readdir(path.join(host.runtimeRoot, 'state/runtime/runners'))).toEqual([
      host.sha,
    ]);
    /* Nothing of the release is left in the staging area it was launched from. */
    expect((await stagingRoots()).filter((entry) => !stagedBefore.has(entry))).toEqual(
      [],
    );
  }, 300_000);

  /*
   * The local transport executes on this host, so it is asked what this host can carry before the first
   * write. A project that builds in place has no portable bytes to deliver, and the refusal arrives
   * before a staging root, a checkout or a lock exists, with the code the engine would refuse with.
   */
  test('refuses an artifact delivery the project cannot carry before it writes anything', async () => {
    const host = await createLoopbackDeployFixture();
    const request = DeployRequestSchema.parse({ mode: 'local' });
    const planned = await resolveRequestedPlan(host.config, request, host.executables);
    const artifact = {
      identity: computeArtifactIdentity({
        release: computeReleaseIdentity({
          sha: planned.targetSha,
          buildInputFingerprints: {},
        }),
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
      }),
      gates: await executeReleaseGates({
        project: host.config.project,
        projectRoot: host.projectRoot,
        plan: planned.plan,
      }),
    };

    await expect(
      deployProject(host.config, request, host.executables, undefined, artifact),
    ).rejects.toThrow(/^artifact-channel-requires-portable-build: /);
    /* Nothing was laid down: no release root exists on the host. */
    expect(
      await readdir(path.join(host.runtimeRoot, 'releases')).catch(() => null),
    ).toBeNull();
  }, 120_000);

  /*
   * The workspace publication the owner actually performs: edit files in the clone, deploy,
   * commit nothing. The snapshot must carry both staged and unstaged work,
   * while the owner's history, branch and index stay byte-identical.
   */
  /*
   * A delivery service drops a task into the checkout's `docs/` while a release runs. The release
   * builds the commit, and `docs/**` is declared outside every shipped byte, so the untracked file
   * does not stop the deploy; the same file in a shipped path still does.
   */
  test('deploys HEAD past an untracked file in an ignored path and refuses one in a shipped path', async () => {
    const host = await createLoopbackDeployFixture();
    const graph = host.config.componentGraph;
    if (!graph) throw new Error('the loopback fixture declares a component graph');
    const config = defineReleaseDeployConfig({
      ...host.config,
      componentGraph: { ...graph, ignoredPaths: ['docs/**'] },
    });
    const executables = {
      ...host.executables,
      ssh: path.join(host.root, 'bin', 'absent-ssh'),
      scp: path.join(host.root, 'bin', 'absent-scp'),
    };
    const request: Parameters<typeof deployProject>[1] = {
      mode: 'local',
      forceFull: false,
      dirty: false,
      repairHistory: false,
      json: false,
    };
    await mkdir(path.join(config.projectRoot, 'docs/backlog/inbox'), { recursive: true });
    await writeFile(
      path.join(config.projectRoot, 'docs/backlog/inbox/2026-12-03-handed-over.md'),
      '# delivered while the release ran\n',
    );
    const result = await deployProject(config, request, executables);
    expect(result.status).toBe('succeeded');
    expect(result.sha).toBe(host.sha);
    expect(result.snapshot).toBeNull();

    await writeFile(path.join(config.projectRoot, 'scripts/extra.ts'), 'export {};\n');
    await expect(deployProject(config, request, executables)).rejects.toThrow(
      'Release repository is not clean:\n?? scripts/extra.ts',
    );
  }, 300_000);

  test('deploys a dirty working tree as a snapshot without touching history or index', async () => {
    const host = await createLoopbackDeployFixture();
    const projectRoot = host.config.projectRoot;
    const git = (...args: string[]) =>
      runStageCommand({
        command: 'git',
        args,
        cwd: projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      });

    /* Unstaged edit of a tracked file plus a deliberately staged new file. */
    await writeFile(
      path.join(projectRoot, 'scripts/build.ts'),
      "await Bun.write('build-output', 'built-from-dirty-tree');\n",
    );
    await writeFile(path.join(projectRoot, 'staged-note.txt'), 'review buffer\n');
    await git('add', 'staged-note.txt');
    const stagedBefore = (await git('diff', '--cached', '--name-only')).stdout;

    const executables = {
      ...host.executables,
      ssh: path.join(host.root, 'bin', 'absent-ssh'),
      scp: path.join(host.root, 'bin', 'absent-scp'),
    };

    /* The strict default first: a dirty tree without the flag stays an error. */
    await expect(
      deployProject(
        host.config,
        {
          mode: 'local',
          forceFull: false,
          dirty: false,
          repairHistory: false,
          json: false,
        },
        executables,
      ),
    ).rejects.toThrow('Release repository is not clean');

    const result = await deployProject(
      host.config,
      { mode: 'local', forceFull: false, dirty: true, repairHistory: false, json: false },
      executables,
    );

    expect(result.status).toBe('succeeded');
    expect(result.snapshot).toEqual({
      baseSha: host.sha,
      parentSha: host.sha,
      branch: 'main',
    });
    expect(result.sha).not.toBe(host.sha);

    /* The release carries both kinds of uncommitted work. */
    const releaseRoot = path.join(host.runtimeRoot, 'releases', result.sha);
    expect(await readFile(path.join(releaseRoot, 'scripts/build.ts'), 'utf8')).toContain(
      'built-from-dirty-tree',
    );
    expect(await readFile(path.join(releaseRoot, 'staged-note.txt'), 'utf8')).toContain(
      'review buffer',
    );

    /* History, branch and the owner's index are untouched. */
    expect((await git('rev-parse', 'HEAD')).stdout).toBe(host.sha);
    expect((await git('rev-list', '--count', 'main')).stdout).toBe('1');
    expect((await git('diff', '--cached', '--name-only')).stdout).toBe(stagedBefore);
    expect((await git('status', '--porcelain')).stdout).toContain('scripts/build.ts');

    /* The exact snapshot is published on origin under its own ref. */
    const published = (
      await git('ls-remote', 'origin', `refs/devkit/snapshots/${result.sha}`)
    ).stdout;
    expect(published).toContain(result.sha);
  }, 300_000);

  test('activates two sequential full dirty snapshots on one production chain', async () => {
    const host = await createLoopbackDeployFixture({ supervisedProcesses: true });
    const projectRoot = host.config.projectRoot;
    const git = (...args: string[]) =>
      runStageCommand({
        command: 'git',
        args,
        cwd: projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      });
    await writeFile(path.join(projectRoot, 'reviewed.txt'), 'staged review buffer\n');
    await git('add', 'reviewed.txt');
    const branchBefore = (await git('rev-parse', 'refs/heads/main')).stdout;
    const indexBefore = (await git('diff', '--cached', '--binary')).stdout;
    const executables = {
      ...host.executables,
      ssh: path.join(host.root, 'bin', 'absent-ssh'),
      scp: path.join(host.root, 'bin', 'absent-scp'),
    };
    const request = {
      mode: 'local',
      forceFull: true,
      dirty: true,
      repairHistory: false,
      json: false,
    } satisfies Parameters<typeof deployProject>[1];

    await writeFile(
      path.join(projectRoot, 'scripts/build.ts'),
      "await Bun.write('build-output', 'dirty-one');\n",
    );
    const first = await deployProject(host.config, request, executables);
    await writeFile(
      path.join(projectRoot, 'scripts/build.ts'),
      "await Bun.write('build-output', 'dirty-two');\n",
    );
    const second = await deployProject(host.config, request, executables);

    expect(first.status).toBe('succeeded');
    expect(second.status).toBe('succeeded');
    expect(second.snapshot).toEqual({
      baseSha: host.sha,
      parentSha: first.sha,
      branch: 'main',
    });
    expect(
      (
        await runProcess(
          ['git', 'merge-base', '--is-ancestor', first.sha, second.sha],
          projectRoot,
        )
      ).exitCode,
    ).toBe(0);
    expect((await git('diff', '--name-only', first.sha, second.sha)).stdout).toBe(
      'scripts/build.ts',
    );
    expect(second.activationOperations.map((operation) => operation.id)).toContain(
      'start-reload',
    );
    const receipt = await Bun.file(
      path.join(host.runtimeRoot, 'state/runtime/receipts', `${second.sha}.json`),
    ).json();
    expect(receipt).toMatchObject({ status: 'verified', sha: second.sha });
    expect(path.basename(await realpath(path.join(host.runtimeRoot, 'current')))).toBe(
      second.sha,
    );
    expect((await git('rev-parse', 'refs/heads/main')).stdout).toBe(branchBefore);
    expect((await git('diff', '--cached', '--binary')).stdout).toBe(indexBefore);
    expect(await readFile(path.join(projectRoot, 'scripts/build.ts'), 'utf8')).toContain(
      'dirty-two',
    );
  }, 300_000);
});
