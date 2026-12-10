import { expect, test } from 'bun:test';
import { appendFile, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ReleaseCommandResultSchema,
  ReleaseProgressEventSchema,
} from 'stitchdevkit/release';
import { writeFileAtomic } from 'stitchkit/files';
import { commit, git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { until, untilModulePath } from '../../../../test/fixtures/until.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import { formatReleaseResult } from '../src/release/result.ts';
import { ReleaseTerminalResultSchema } from '../src/release/terminal-result.ts';
import { kernelFileLockIsAvailable } from '../src/system/kernel-file-lock.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

test('a compiled consumer CLI and retained rollback accept native public verification', async () => {
  const f = await createLoopbackDeployFixture({
    supervisedProcesses: true,
    publicProbes: true,
    observed: true,
  });
  const activationRefusal = path.join(f.root, 'refuse-activation');
  await appendFile(
    path.join(f.projectRoot, 'scripts/project.ts'),
    `
const activate = project.processSupervisor.activate;
project.processSupervisor.activate = async (...args) => {
  if (await Bun.file(${JSON.stringify(activationRefusal)}).exists()) {
    throw new Error('retained supervisor refused activation');
  }
  return activate(...args);
};
`,
  );

  await git(f.projectRoot, 'add', 'scripts/project.ts');
  await commit(f.projectRoot, 'declare a controllable retained supervisor');
  await git(f.projectRoot, 'push', 'origin', 'main');
  const firstSha = await git(f.projectRoot, 'rev-parse', 'HEAD');
  const entry = path.join(f.root, 'deploy-cli.ts');
  const bundle = path.join(f.root, 'deploy-cli.js');
  const sdk = Bun.resolveSync('stitchdevkit/release', import.meta.dir);
  await writeFile(
    entry,
    `import { defineReleaseDeployConfig, runReleaseProjectCommand } from ${JSON.stringify(Bun.resolveSync('stitchdevkit/release', import.meta.dir))};
import { project } from ${JSON.stringify(path.join(f.projectRoot, 'scripts/project.ts'))};
const releaseDeployConfig = defineReleaseDeployConfig({ ...${JSON.stringify(f.config)}, project, releaseTransition: { stateDirectory: "release-transitions" } });
await runReleaseProjectCommand({ declaration: { releaseDeployConfig }, projectRoot: releaseDeployConfig.projectRoot, node: { targetRoot: ${JSON.stringify(f.nodeRoot)} }, args: ['deploy', ...Bun.argv.slice(2)] });
`,
  );
  await runStageCommand({
    command: process.execPath,
    args: ['build', entry, '--target=bun', '--external', sdk, '--outfile', bundle],
    cwd: f.root,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const environmentWith = {
    PATH: `${path.join(f.root, 'bin')}:${Bun.env.PATH}`,
    HOME: f.root,
    XDG_CONFIG_HOME: path.join(f.root, 'config'),
  };
  const command = (args: string[]) =>
    runProcess([process.execPath, bundle, ...args], f.projectRoot, {
      environmentWith,
      exact: true,
      timeoutMs: 60_000,
    });
  const cli = async (args: string[]) => {
    const { exitCode: code, stdout, stderr } = await command(args);
    if (code !== 0)
      throw new Error(`consumer CLI exit ${code}: ${stderr}\n${stdout.slice(-6000)}`);
    return { stdout, stderr };
  };
  const resultFile = path.join(f.root, 'deploy-result.json');
  await cli(['--local', '--json', '--result-file', resultFile]);
  const deployed = ReleaseCommandResultSchema.parse(
    JSON.parse(await readFile(resultFile, 'utf8')),
  );
  expect(deployed.status).toBe('succeeded');
  expect(deployed.verificationOperations.map((operation) => operation.id)).toEqual([
    'database',
    'output-integrity',
    'process-stability',
    'probes',
    'logs',
    'public-probes',
  ]);
  expect(formatReleaseResult(deployed)).toContain('public-probes=');
  const originalResult = await readFile(resultFile, 'utf8');
  const args = [
    'result',
    '--sha',
    firstSha,
    '--attempt',
    deployed.attemptId ?? '',
    '--invocation-id',
    deployed.invocationId ?? '',
    '--local',
  ];
  const terminal = ReleaseTerminalResultSchema.parse(
    JSON.parse((await cli([...args, '--json'])).stdout),
  );
  expect(terminal.association).toBe('receipt-bound');
  if (terminal.status !== 'verified')
    throw new Error('Expected verified terminal result');
  expect(terminal.verification.operations).toEqual(deployed.verificationOperations);
  expect((await cli(args)).stdout).toContain('Original operator outcome is retained');
  expect(await readFile(resultFile, 'utf8')).toBe(originalResult);
  const { exitCode: invalidCode, stderr: invalidStderr } = await runProcess(
    [process.execPath, bundle, ...args, '--result-file', resultFile],
    f.projectRoot,
    { environmentWith, exact: true },
  );
  expect(invalidCode).toBe(1);
  expect(invalidStderr).toContain('Usage: deploy result');
  expect(await readFile(resultFile, 'utf8')).toBe(originalResult);

  // A second real release leaves the first runner available for native rollback.
  await writeFile(path.join(f.projectRoot, 'note.txt'), 'second release\n');
  for (const args of [
    ['add', 'note.txt'],
    ['commit', '-m', 'second release'],
    ['push', 'origin', 'main'],
  ]) {
    await runStageCommand({
      command: 'git',
      args,
      cwd: f.projectRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  const secondSha = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: f.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  await executeDeployTransport({
    config: f.config,
    sha: secondSha,
    activeSha: firstSha,
    plan: loopbackReleasePlan,
    mode: 'direct',
    startedAt: new Date(),
    orchestration: [],
    executables: f.executables,
    invocationId: crypto.randomUUID(),
  });

  const probeReady = path.join(f.root, 'current-probe-ready');
  const probeAnswer = path.join(f.root, 'current-probe-answer');
  const projectFile = path.join(f.projectRoot, 'scripts/project.ts');
  await appendFile(
    projectFile,
    `
import { untilRead } from ${JSON.stringify(untilModulePath)};
project.probes.push({
  id: 'current-only-ready',
  phase: 'public',
  verify: async (context) => {
    await Bun.write(${JSON.stringify(probeReady)}, context.sha);
    const reply = await untilRead(
      async () => {
        const answer = Bun.file(${JSON.stringify(probeAnswer)});
        return (await answer.exists()) ? await answer.text() : null;
      },
      (value) => value === 'continue' || value === 'refuse',
      30_000,
      'operator answered the current probe',
    );
    if (reply === 'refuse') throw new Error('current-only probe refused');
  },
});
`,
  );
  const current = path.join(f.runtimeRoot, 'current');
  const transitions = path.join(f.runtimeRoot, 'state/release-transitions');
  const inspect = async (invocationId: string) => {
    const page = await readObservationJournal({ runtimeRoot: f.runtimeRoot });
    if (page.status !== 'ok') throw new Error('Rollback journal was unreadable');
    return page.records.filter((event) => event.invocationId === invocationId);
  };
  for (const scenario of [
    { name: 'passed', sha: firstSha, status: 'verified', exit: 0 },
    { name: 'probe-refused', sha: secondSha, status: 'failed', exit: 1 },
    { name: 'cancelled', sha: firstSha, status: 'failed', exit: 1 },
    { name: 'sha-changed', sha: secondSha, status: 'failed', exit: 1 },
  ]) {
    await rm(probeReady, { force: true });
    await rm(probeAnswer, { force: true });
    const invocationId = crypto.randomUUID();
    const destination = path.join(f.root, `${invocationId}.json`);
    const progress = path.join(f.root, `${invocationId}.ndjson`);
    const transitionFile = path.join(transitions, `${invocationId}.json`);
    const progressEvents = async () =>
      (await readFile(progress, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => ReleaseProgressEventSchema.parse(JSON.parse(line)));
    let ended: Awaited<ReturnType<typeof command>> | undefined;
    const running = command([
      '--rollback',
      scenario.sha,
      '--actions',
      '--invocation-id',
      invocationId,
      '--json',
      '--result-file',
      destination,
      '--progress-file',
      progress,
    ]).then((result) => {
      ended = result;
      return result;
    });
    try {
      await until(
        async () => {
          if (ended)
            throw new Error(
              `Rollback ended before its current probe: ${ended.stderr}\n${ended.stdout}`,
            );
          const ready = Bun.file(probeReady);
          return (await ready.exists()) && (await ready.text()) === scenario.sha;
        },
        45_000,
        'the fresh public probe entered',
      );
      expect(await Bun.file(probeReady).text()).toBe(scenario.sha);
      expect(await readlink(current)).toContain(scenario.sha);
      expect(await Bun.file(destination).exists()).toBeFalse();
      expect(await Bun.file(transitionFile).exists()).toBeFalse();
      expect(
        (await progressEvents()).some((event) => event.kind === 'attempt.finished'),
      ).toBeFalse();
      expect((await inspect(invocationId)).map((event) => event.payload.state)).toEqual([
        'running',
      ]);
      expect(
        await kernelFileLockIsAvailable(path.join(f.runtimeRoot, '.deploy.lock')),
      ).toBeFalse();
      if (scenario.name === 'cancelled') await cli(['cancel', '--sha', scenario.sha]);
      if (scenario.name === 'sha-changed') {
        await rm(current);
        await symlink(path.join('releases', firstSha), current);
      }
    } finally {
      await writeFileAtomic(
        probeAnswer,
        scenario.name === 'probe-refused' ? 'refuse' : 'continue',
      );
      await running;
    }

    const { exitCode, stdout, stderr } = await running;
    expect(exitCode, `${scenario.name}: ${stderr}\n${stdout}`).toBe(scenario.exit);
    expect(stdout.trim().split('\n')).toHaveLength(1);
    expect(stdout).toBe(await readFile(destination, 'utf8'));
    const rollback = ReleaseCommandResultSchema.parse(JSON.parse(stdout));
    expect(rollback).toMatchObject({
      command: 'rollback',
      sha: scenario.sha,
      invocationId,
      transport: 'direct',
      status: scenario.exit === 0 ? 'succeeded' : 'failed',
      rollback: { verification: { status: scenario.status } },
    });
    const nodeEvents = await inspect(invocationId);
    expect(nodeEvents.map((event) => event.payload.state)).toEqual([
      'running',
      scenario.status,
    ]);
    expect(
      nodeEvents.every(
        (event) => event.sha === scenario.sha && event.attemptId === rollback.attemptId,
      ),
    ).toBeTrue();
    const terminalEvents = (await progressEvents()).filter(
      (event) => event.kind === 'attempt.finished',
    );
    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]).toMatchObject({
      invocationId,
      sha: scenario.sha,
      productionTouched: true,
      outcome: scenario.exit === 0 ? 'released' : 'manual-required',
    });
    expect(rollback.transition).toEqual(await Bun.file(transitionFile).json());
    expect(rollback.transition).toMatchObject({
      invocationId,
      command: 'rollback',
      outcome: scenario.status,
      stages: ['activated', scenario.status],
    });
    expect(rollback.reportPaths).toHaveLength(2);
    const retained = await Bun.file(rollback.reportPaths[1] ?? '').json();
    expect(retained).toMatchObject({
      command: 'rollback',
      sha: scenario.sha,
      status: 'verified',
    });
    expect(retained.invocationId ?? null).toBeNull();
    expect(retained.attemptId).toBe(rollback.rollback?.retainedAttemptId);
    const terminal = ReleaseTerminalResultSchema.parse(
      JSON.parse(
        (
          await cli([
            'result',
            '--sha',
            scenario.sha,
            '--attempt',
            rollback.attemptId ?? '',
            '--invocation-id',
            invocationId,
            '--json',
            '--progress-file',
            progress,
          ])
        ).stdout,
      ),
    );
    expect(terminal).toMatchObject({
      status: scenario.status,
      sha: scenario.sha,
      invocationId,
      receipt: null,
    });
    if (scenario.name === 'passed') {
      expect(rollback.probes).toHaveProperty('current-only-ready');
      expect(terminal.association).toBe('rollback-attempt');
      expect(
        ReleaseTerminalResultSchema.safeParse({
          ...terminal,
          attempt: { ...terminal.attempt, finishedAt: null },
        }).success,
      ).toBeFalse();
      const originalEvents = await progressEvents();
      const repeated = await command([
        '--rollback',
        scenario.sha,
        '--invocation-id',
        invocationId,
        '--json',
        '--progress-file',
        progress,
      ]);
      expect(repeated.exitCode).toBe(1);
      expect(repeated.stdout).toBe('');
      expect(repeated.stderr).toContain('rollback-progress-already-exists');
      expect(await progressEvents()).toEqual(originalEvents);
      expect(await inspect(invocationId)).toEqual(nodeEvents);
      expect(formatReleaseResult(rollback)).toContain('public-probes=');
    } else {
      expect(rollback.failure?.stage).toBe('verify');
      expect(rollback.freshVerification).toBeNull();
      expect(rollback.failure?.detail).toContain(
        scenario.name === 'probe-refused'
          ? 'current-only probe refused'
          : scenario.name === 'cancelled'
            ? 'was cancelled'
            : 'changed during public verification',
      );
    }
  }

  // The retained supervisor itself refuses the next switch, before any fresh verification.
  await writeFile(activationRefusal, '');
  await rm(probeReady, { force: true });
  const refusedInvocation = crypto.randomUUID();
  const refused = await command([
    '--rollback',
    secondSha,
    '--invocation-id',
    refusedInvocation,
    '--json',
  ]);
  expect(refused.exitCode, refused.stderr).toBe(1);
  const refusedResult = ReleaseCommandResultSchema.parse(JSON.parse(refused.stdout));
  expect(refusedResult).toMatchObject({
    status: 'failed',
    sha: secondSha,
    invocationId: refusedInvocation,
    failure: { stage: 'activate' },
    rollback: { verification: { status: 'not-run' } },
  });
  expect(await Bun.file(probeReady).exists()).toBeFalse();
  expect(await readlink(current)).toContain(firstSha);
  expect((await inspect(refusedInvocation)).map((event) => event.payload.state)).toEqual([
    'failed',
  ]);
}, 160_000);
