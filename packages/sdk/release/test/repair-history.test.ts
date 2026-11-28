import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import {
  reanchorEquivalentProductionHistory,
  repairProjectHistory,
} from '../src/transports/repair.ts';
import { resolveLocalProductionIdentity } from '../src/transports/repository.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

describe('history rewrite repair', () => {
  test('realigns the refused mirror and lets the next release proceed', async () => {
    const host = await createLoopbackDeployFixture();
    const projectRoot = host.config.projectRoot;
    const repositoryRoot = host.config.project.repositoryRoot;
    const git = (cwd: string, ...args: string[]) =>
      runStageCommand({
        command: 'git',
        args,
        cwd,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      });

    /* The operator rewrites history: same tree, new commit identity. */
    await git(projectRoot, 'commit', '--amend', '--no-edit', '-m', 'rewritten history');
    const rewrittenSha = (await git(projectRoot, 'rev-parse', 'HEAD')).stdout;
    expect(rewrittenSha).not.toBe(host.sha);
    await git(projectRoot, 'push', '--force', 'origin', 'main');

    /* The mirror refuses the rewrite — by design, not by accident. */
    const refused = await runStageCommand({
      command: 'git',
      args: ['-C', repositoryRoot, 'fetch', projectRoot, 'main:main'],
      cwd: projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    expect(refused.exitCode).not.toBe(0);

    const repaired = await repairProjectHistory(host.config, 'local');
    expect(repaired).toEqual({
      branch: 'main',
      sha: rewrittenSha,
      originAligned: true,
    });
    expect((await git(repositoryRoot, 'rev-parse', 'refs/heads/main')).stdout).toBe(
      rewrittenSha,
    );

    /* The next ordinary release over the realigned mirror just works. */
    const result = await executeDeployTransport({
      config: host.config,
      sha: rewrittenSha,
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
    expect(result.status).toBe('succeeded');
    expect(result.sha).toBe(rewrittenSha);
  }, 300_000);

  test('re-anchors a 100+ commit equivalent rewrite while runtime identity stays exact', async () => {
    const host = await createLoopbackDeployFixture();
    const git = (cwd: string, ...args: string[]) =>
      runStageCommand({
        command: 'git',
        args,
        cwd,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      });
    await executeDeployTransport({
      config: host.config,
      sha: host.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      mode: 'local',
      startedAt: new Date(),
      orchestration: [],
      executables: host.executables,
    });
    const before = await resolveLocalProductionIdentity(host.config);
    if (!before) throw new Error('Fixture serving identity missing');
    const tree = (await git(host.config.projectRoot, 'rev-parse', `${host.sha}^{tree}`))
      .stdout;
    let replacement = (
      await git(host.config.projectRoot, 'commit-tree', tree, '-m', 'rewritten root')
    ).stdout;
    for (let index = 0; index < 105; index += 1) {
      replacement = (
        await git(
          host.config.projectRoot,
          'commit-tree',
          tree,
          '-p',
          replacement,
          '-m',
          `rewritten ${index}`,
        )
      ).stdout;
    }
    await git(host.config.projectRoot, 'update-ref', 'refs/heads/main', replacement);
    await git(host.config.projectRoot, 'push', '--force', 'origin', 'main');

    await expect(repairProjectHistory(host.config, 'local')).rejects.toThrow(
      '--reanchor-equivalent-history',
    );
    const reanchored = await reanchorEquivalentProductionHistory(host.config, 'local', {
      oldSha: host.sha,
      replacementSha: replacement,
    });
    expect(reanchored).toMatchObject({
      runtimeSha: host.sha,
      lineageAnchorSha: replacement,
    });
    expect(await resolveLocalProductionIdentity(host.config)).toEqual({
      ...before,
      lineageAnchorSha: replacement,
    });

    await Bun.write(path.join(host.config.projectRoot, 'forward.txt'), 'forward\n');
    await git(host.config.projectRoot, 'add', 'forward.txt');
    await git(host.config.projectRoot, 'commit', '-m', 'forward after rewrite');
    const forward = (await git(host.config.projectRoot, 'rev-parse', 'HEAD')).stdout;
    await git(host.config.projectRoot, 'push', 'origin', 'main');
    const result = await executeDeployTransport({
      config: host.config,
      sha: forward,
      activeSha: replacement,
      lineageAnchorSha: replacement,
      plan: loopbackReleasePlan,
      mode: 'local',
      startedAt: new Date(),
      orchestration: [],
      executables: host.executables,
    });
    expect(result.status).toBe('succeeded');
    expect((await resolveLocalProductionIdentity(host.config))?.runtimeSha).toBe(forward);
  }, 300_000);
});
