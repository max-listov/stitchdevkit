import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/pm2.ts';
import { readPm2Environment } from '../../src/adapters/pm2-environment.ts';
import { captureInitialPm2 } from '../../src/adapters/pm2-initial-adoption.ts';
import { recoverInitialPm2 } from '../../src/adapters/pm2-initial-recovery.ts';
import { readApps } from '../../src/adapters/pm2-inspection.ts';
import type { ReleaseProcessActivationInput } from '../../src/contract/adapters.ts';
import { getReleaseProcessBindingEnvironment } from '../../src/contract/environment.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../../src/engine/command.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../../src/engine/outcome-schema.ts';
import { runRelease } from '../../src/engine/release.ts';
import { ReleaseActivationAttemptSchema } from '../../src/managed-application/application-activation-attempt.ts';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../../src/managed-application/application-activation-context.ts';
import { createReleaseFixture, fixtureReleasePlan } from '../project-fixture.ts';
import { readApplicationActivationContext } from './application-activation-producer.ts';
import { writeApplicationManifest } from './application-manifest.fixture.ts';

test('isolated PM2 first adoption preserves state and restores original process after failure', async () => {
  const fixture = await createReleaseFixture();
  const oldRoot = path.join(fixture.root, 'old');
  const cwd = path.join(oldRoot, 'app');
  const temp = path.join(cwd, 'temp');
  const media = path.join(oldRoot, 'media');
  const releaseRoot = path.join(fixture.runtimeRoot, 'releases', fixture.sha);
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  for (const dir of [temp, media, releaseRoot, path.join(stateRoot, 'logs')])
    await mkdir(dir, { recursive: true });
  const fileSource = Bun.env.INITIAL_STATE_SOURCE === 'file';
  const stateConfig = 'TEMP_DIR=./temp\nMEDIA_DIR=../media\n';
  const stateFile = path.join(cwd, '.env');
  if (fileSource) await writeFile(stateFile, stateConfig);
  const code = `
const fs = require('node:fs');
if (process.env.DEVKIT_APPLICATION_ACTIVATION_CONTEXT) {
  fs.writeFileSync(${JSON.stringify(path.join(fixture.root, 'activation-observed.json'))}, process.env.DEVKIT_APPLICATION_ACTIVATION_CONTEXT);
  fs.writeFileSync(${JSON.stringify(path.join(fixture.root, 'epoch-observed.json'))}, JSON.stringify({ pid: process.pid, startTime: Number(process.env.pm_uptime) }));
}
if (fs.existsSync('.env')) {
  const values = require('node:util').parseEnv(fs.readFileSync('.env', 'utf8'));
  for (const [name, value] of Object.entries(values)) process.env[name] ??= value;
}
for (const name of ['TEMP_DIR', 'MEDIA_DIR']) {
  if (process.env[name]) fs.writeFileSync(require('node:path').join(process.env[name], 'loaded'), name);
}
setInterval(() => {}, 1000);\n`;
  await writeFile(path.join(cwd, 'worker.js'), code);
  await writeFile(path.join(releaseRoot, 'worker.js'), code);
  await writeFile(path.join(temp, 'keep'), 'temp');
  await writeFile(path.join(media, 'keep'), 'media');
  const legacy = path.join(oldRoot, 'ecosystem.json');
  await writeFile(
    legacy,
    JSON.stringify({
      apps: [
        {
          name: 'fixture-api',
          script: path.join(cwd, 'worker.js'),
          cwd,
          interpreter: 'node',
          time: true,
          log_type: 'json',
          env: {
            PORT: 3080,
            FEATURE_ENABLED: false,
            ...(fileSource
              ? { NODE_ENV: 'production' }
              : { TEMP_DIR: './temp', MEDIA_DIR: '../media' }),
          },
          out_file: path.join(stateRoot, 'logs/out.log'),
          error_file: path.join(stateRoot, 'logs/error.log'),
        },
        { name: 'independent', script: path.join(cwd, 'worker.js'), cwd },
      ],
    }),
  );
  const ecosystem = path.join(releaseRoot, 'ecosystem.json');
  const declaration = {
    processes: {
      'fixture-api': {
        root: oldRoot,
        artifacts: ['app/worker.js'],
        stateEnvironment: ['TEMP_DIR', 'MEDIA_DIR'],
        stateEnvironmentFile: fileSource
          ? {
              path: stateFile,
              sha256: createHash('sha256').update(stateConfig).digest('hex'),
            }
          : undefined,
      },
    },
  };
  const supervisor = createPm2Supervisor({
    applicationLifecycle: {
      timeoutMs: 1000,
      prepare: async (request) => {
        expect(request.predecessor).toBeNull();
        expect(request.successor?.processName).toBe('fixture-api');
        expect((await readApps(project))[0]?.pm2_env.DEVKIT_RELEASE_SHA).toBeUndefined();
      },
    },

    initialAdoption: declaration,
  });
  const project = defineReleaseProject({
    ...fixture.project,
    processSupervisor: supervisor,
    processes: [
      {
        name: 'fixture-api',
        cwd: '.',
        executable: 'worker.js',
        interpreter: process.execPath,
        outputs: ['worker.js'],
        stateRootEnv: [],
        statePathsEnv: { TEMP_DIR: temp, MEDIA_DIR: media },
        logs: {
          out: 'logs/out.log',
          error: 'logs/error.log',
          combined: 'logs/combined.log',
        },
      },
    ],
  });
  const context = {
    activation: ReleaseActivationAttemptSchema.parse({
      invocationId: randomUUID(),
      attemptId: randomUUID(),
      activationId: randomUUID(),
      sha: fixture.sha,
      purpose: 'activation',
    }),
    project,
    sha: fixture.sha,
    releaseRoot,
    stateRoot,
    currentLink: path.join(fixture.runtimeRoot, 'current'),
  };
  const env = getReleaseProcessBindingEnvironment(project, 'fixture-api', context);
  await writeFile(
    ecosystem,
    JSON.stringify({
      apps: [
        {
          name: 'fixture-api',
          script: path.join(releaseRoot, 'worker.js'),
          cwd: releaseRoot,
          interpreter: 'node',
          env,
          out_file: path.join(stateRoot, 'logs/out.log'),
          error_file: path.join(stateRoot, 'logs/error.log'),
          log_file: path.join(stateRoot, 'logs/combined.log'),
        },
      ],
    }),
  );
  const input: ReleaseProcessActivationInput = {
    privateEnvironment: {},
    sameRelease: false,
    previouslyVerified: false,
    targetBindingStrategy: 'disruptive',
    selectedProcesses: ['fixture-api'],
    actions: { 'fixture-api': 'reconcile' },
    before: {},
    bindings: {
      'fixture-api': {
        sha: fixture.sha,
        releaseRoot,
        outputs: {},
        releaseEnvironment: env,
      },
    },
    async switchCurrent() {},
  };
  await writeApplicationManifest(releaseRoot, fixture.sha, 'fixture-api');
  await runStageCommand({
    command: 'pm2',
    args: ['start', legacy],
    cwd: oldRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  try {
    const original = await readApps(project);
    if (fileSource) {
      expect(readPm2Environment(original[0]?.pm2_env.env).TEMP_DIR).toBeUndefined();
      const withoutSource = {
        processes: {
          'fixture-api': {
            ...declaration.processes['fixture-api'],
            stateEnvironmentFile: undefined,
          },
        },
      };
      await expect(
        captureInitialPm2(context, input, original, withoutSource),
      ).rejects.toThrow('explicit and absolute');
      expect((await readApps(project))[0]?.pid).toBe(original[0]?.pid);
      expect(await readFile(path.join(temp, 'loaded'), 'utf8')).toBe('TEMP_DIR');
      expect(await readFile(path.join(media, 'loaded'), 'utf8')).toBe('MEDIA_DIR');
    }
    const independentBefore = await runStageCommand({
      command: 'pm2',
      args: ['pid', 'independent'],
      cwd: oldRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
    await expect(captureInitialPm2(context, input, original, undefined)).rejects.toThrow(
      'requires explicit',
    );
    const unsafe = {
      ...input,
      bindings: {
        'fixture-api': {
          ...input.bindings['fixture-api'],
          sha: fixture.sha,
          releaseRoot,
          outputs: {},
          releaseEnvironment: { ...env, TEMP_DIR: media },
        },
      },
    };
    await expect(
      captureInitialPm2(context, unsafe, original, declaration),
    ).rejects.toThrow('changes its target');
    expect((await readApps(project))[0]?.pid).toBe(original[0]?.pid);
    const result = await supervisor.activate(context, input);
    expect(result.after['fixture-api']?.releaseSha).toBe(fixture.sha);
    await until(
      () => Bun.file(path.join(fixture.root, 'activation-observed.json')).exists(),
      5_000,
      'successor context not delivered',
    );
    const delivered = readApplicationActivationContext(
      await Bun.file(path.join(fixture.root, 'activation-observed.json')).text(),
      'fixture-api',
    );
    expect(delivered?.activation.attemptId).toBe(context.activation.attemptId);
    expect(delivered?.releaseSha).toBe(fixture.sha);
    const epoch = z
      .strictObject({ pid: z.number(), startTime: z.number().positive() })
      .parse(await Bun.file(path.join(fixture.root, 'epoch-observed.json')).json());
    const successor = result.after['fixture-api'];
    if (!successor) throw new Error('successor snapshot missing');
    expect(epoch.pid).toBe(successor.pid);
    expect(successor.startTime).toEqual({
      status: 'known',
      value: epoch.startTime,
      domain: 'unix-epoch',
      unit: 'milliseconds',
    });
    expect(
      (await readApps(project))[0]?.pm2_env[APPLICATION_ACTIVATION_CONTEXT_ENV],
    ).toBeDefined();
    expect(
      (await stat(path.join(stateRoot, 'initial-adoption/checkpoint.json'))).mode & 0o777,
    ).toBe(0o600);
    await writeFile(path.join(cwd, 'worker.js'), 'changed predecessor');
    await expect(recoverInitialPm2(context)).rejects.toThrow('artifact changed');
    expect((await readApps(project))[0]?.pid).toBe(result.after['fixture-api']?.pid);
    await writeFile(path.join(cwd, 'worker.js'), code);
    if (fileSource) {
      await writeFile(stateFile, 'TEMP_DIR=./elsewhere\n');
      await expect(recoverInitialPm2(context)).rejects.toThrow(
        'configuration identity changed',
      );
      expect((await readApps(project))[0]?.pid).toBe(result.after['fixture-api']?.pid);
      await writeFile(stateFile, stateConfig);
    }
    expect(await recoverInitialPm2(context)).toBe(true);
    expect(await recoverInitialPm2(context)).toBe(true);
    const restored = (await readApps(project))[0];
    expect(restored?.pm2_env.pm_cwd).toBe(cwd);
    expect(restored?.pm2_env.DEVKIT_RELEASE_SHA).toBeUndefined();
    for (const key of ['time', 'log_date_format', 'log_type']) {
      expect(restored?.pm2_env[key]).toBe(original[0]?.pm2_env[key]);
    }
    expect(readPm2Environment(restored?.pm2_env.env)).toMatchObject({
      PORT: '3080',
      FEATURE_ENABLED: 'false',
    });
    if (fileSource) {
      const restoredEnv = readPm2Environment(restored?.pm2_env.env);
      expect(restoredEnv.TEMP_DIR).toBeUndefined();
      expect(restoredEnv.MEDIA_DIR).toBeUndefined();
    }
    expect(await readFile(path.join(temp, 'keep'), 'utf8')).toBe('temp');
    expect(await readFile(path.join(media, 'keep'), 'utf8')).toBe('media');
    const all = await runStageCommand({
      command: 'pm2',
      args: ['pid', 'independent'],
      cwd: oldRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
    expect(Number(all.stdout)).toBeGreaterThan(0);
    expect(all.stdout).toBe(independentBefore.stdout);
    await rm(path.join(releaseRoot, 'worker.js'));
    await expect(supervisor.activate(context, input)).rejects.toThrow(
      'PM2 activation failed',
    );
    expect(await recoverInitialPm2(context)).toBe(true);
    expect((await readApps(project))[0]?.pm2_env.pm_cwd).toBe(cwd);
    await rm(releaseRoot, { recursive: true, force: true });
    const build = {
      executable: 'bun',
      args: [
        '-e',
        `await Bun.write('worker.js', ${JSON.stringify(code)}); await Bun.write('ecosystem.json', ${JSON.stringify(
          JSON.stringify({
            apps: [
              {
                name: 'fixture-api',
                script: path.join(releaseRoot, 'worker.js'),
                cwd: releaseRoot,
                interpreter: 'node',
                env,
                out_file: path.join(stateRoot, 'logs/out.log'),
                error_file: path.join(stateRoot, 'logs/error.log'),
                log_file: path.join(stateRoot, 'logs/combined.log'),
              },
            ],
          }),
        )});`,
      ],
    };
    const failingProject = defineReleaseProject({
      ...project,
      database: undefined,
      buildCaches: [],
      commands: { ...project.commands, build },
      componentCommands: {
        ...project.componentCommands,
        gates: fixture.project.componentCommands?.gates ?? {},
        builds: { 'fixture-build': build },
      },
      probes: [
        {
          id: 'candidate-health',
          phase: 'post-activation',
          async verify() {
            throw new Error('candidate unhealthy');
          },
        },
      ],
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      project: failingProject,
      processMode: 'supervisor',
      plan: {
        ...fixtureReleasePlan,
        databaseImpact: false,
        outputs: ['ecosystem.json', 'worker.js'],
        processOutputs: { 'fixture-api': ['worker.js'] },
        probes: ['candidate-health'],
      },
    });
    await expect(runRelease(options)).rejects.toThrow('candidate unhealthy');
    const layout = createReleaseLayout(options);
    const report = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(report.recovery).toBe('rolled-back');
    expect(await getActiveReleaseSha(layout)).toBeNull();
    expect((await readApps(project))[0]?.pm2_env.pm_cwd).toBe(cwd);
    expect(
      (
        await runStageCommand({
          command: 'pm2',
          args: ['pid', 'independent'],
          cwd: oldRoot,
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
        })
      ).stdout,
    ).toBe(independentBefore.stdout);
    console.log('INITIAL_PM2_RESTORED_STATE_AND_FAILED_ACTIVATION');
  } finally {
    await runStageCommand({
      command: 'pm2',
      args: ['kill'],
      cwd: oldRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
  }
}, 30_000);
