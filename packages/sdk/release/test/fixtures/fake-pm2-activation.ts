import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPm2Supervisor } from '../../src/adapters/pm2.ts';
import { pm2Launch } from '../../src/adapters/pm2-launch.ts';
import { PM2_LOG_WRITER_CONFIGURATION } from '../../src/adapters/pm2-log-writer.ts';
import { pm2RestartPolicy } from '../../src/adapters/pm2-restart-policy.ts';
import {
  type Pm2StopRow,
  Pm2StopRowSchema,
} from '../../src/adapters/pm2-stop-instance.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject, type ReleaseProject } from '../../src/contract/project.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { ReleaseMetadataSchema } from '../../src/engine/evidence-schema.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { writeReleaseMetadata } from '../../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { createReleaseFixture, prepareDeclaredReleaseRoot } from '../project-fixture.ts';

export const oldSha = '1'.repeat(40);
export const newSha = '2'.repeat(40);

export async function withFakePm2Env<T>(
  binDir: string,
  pm2HomeDir: string,
  action: () => Promise<T>,
): Promise<T> {
  const previousPath = Bun.env.PATH;
  const previousPm2Home = Bun.env.PM2_HOME;
  await mkdir(pm2HomeDir, { recursive: true, mode: 0o700 });
  Bun.env.PATH = previousPath ? `${binDir}:${previousPath}` : binDir;
  Bun.env.PM2_HOME = pm2HomeDir;
  try {
    return await action();
  } finally {
    if (previousPath === undefined) delete Bun.env.PATH;
    else Bun.env.PATH = previousPath;
    if (previousPm2Home === undefined) delete Bun.env.PM2_HOME;
    else Bun.env.PM2_HOME = previousPm2Home;
  }
}

export async function installFakePm2(
  binDir: string,
  opts: {
    stateFile: string;
    callsFile: string;
    pm2LogFile?: string;
    errorLogFile?: string;
    writeErrorOnDelete?: string;
    writeErrorOnStart?: string;
  },
): Promise<void> {
  const executable = path.join(binDir, 'pm2');
  const script = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const argv = process.argv.slice(2);
const stateFile = ${JSON.stringify(opts.stateFile)};
const callsFile = ${JSON.stringify(opts.callsFile)};
const pm2LogFile = ${JSON.stringify(opts.pm2LogFile ?? '')};
const errorLogFile = ${JSON.stringify(opts.errorLogFile ?? '')};
const onDelete = ${JSON.stringify(opts.writeErrorOnDelete ?? '')};
const onStart = ${JSON.stringify(opts.writeErrorOnStart ?? '')};
fs.appendFileSync(callsFile, JSON.stringify(argv) + '\\n');
const readRows = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : []);
const writeRows = (rows) => fs.writeFileSync(stateFile, JSON.stringify(rows));
if (argv[0] === 'jlist') { console.log(JSON.stringify(readRows())); process.exit(0); }
if (argv[0] === 'save') {
  if (process.env.PM2_HOME) fs.writeFileSync(path.join(process.env.PM2_HOME, 'dump.pm2'), JSON.stringify(readRows()), { mode: 0o600 });
  process.exit(0);
}
if (argv[0] === 'stop') {
  const rows = readRows();
  const row = rows.find((r) => String(r.pm_id) === argv[1] || r.name === argv[1]);
  if (!row) process.exit(2);
  row.pid = 0; row.pm2_env.status = 'stopped'; row.pm2_env.exit_code = 0;
  if (pm2LogFile) fs.appendFileSync(pm2LogFile, 'App [' + row.name + ':' + row.pm_id + '] exited with code [0] via signal [SIGINT]\\n');
  writeRows(rows); process.exit(0);
}
if (argv[0] === 'delete') {
  if (onDelete && errorLogFile) fs.appendFileSync(errorLogFile, onDelete + '\\n');
  const targets = argv.slice(1);
  writeRows(readRows().filter((r) => !targets.includes(r.name) && !targets.includes(String(r.pm_id))));
  process.exit(0);
}
if (argv[0] === 'start' || argv[0] === 'reload') {
  const eco = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
  const idx = argv.indexOf('--only');
  const only = idx >= 0 ? new Set(argv[idx + 1].split(',')) : null;
  const rows = readRows();
  let nextPmId = rows.reduce((m, r) => Math.max(m, Number(r.pm_id ?? -1)), -1) + 1;
  let nextPid = rows.reduce((m, r) => Math.max(m, Number(r.pid ?? 2000)), 2000) + 1;
  for (const app of eco.apps) {
    if (only && !only.has(app.name)) continue;
    const i = rows.findIndex((r) => r.name === app.name);
    const row = {
      name: app.name, pm_id: i >= 0 ? rows[i].pm_id : nextPmId++, pid: nextPid++,
      pm2_env: {
        ...(app.env ?? {}), args: app.args ?? [], exec_interpreter: app.interpreter,
        exec_mode: 'fork_mode', kill_timeout: app.kill_timeout, log_date_format: app.log_date_format,
        time: app.time, log_type: app.log_type, node_args: app.interpreter_args ?? [],
        autorestart: app.autorestart, max_restarts: app.max_restarts, min_uptime: app.min_uptime,
        restart_delay: app.restart_delay, status: 'online', restart_time: 0, pm_uptime: Date.now(),
        pm_cwd: app.cwd, pm_exec_path: app.script, pm_out_log_path: app.out_file,
        pm_err_log_path: app.error_file, pm_log_path: app.log_file,
      },
    };
    if (i >= 0) rows[i] = row; else rows.push(row);
  }
  writeRows(rows);
  if (argv[0] === 'start' && onStart && errorLogFile) fs.appendFileSync(errorLogFile, onStart + '\\n');
  process.exit(0);
}
process.exit(3);
`;
  await writeFile(executable, script);
  await chmod(executable, 0o700);
}

export function makePm2Row(
  context: ReleaseProcessContext,
  name: string,
  pmId: number,
  pid: number,
  status = 'online',
) {
  const generation = createRuntimeGeneration(context, name);
  const launch = pm2Launch(generation.boot);
  return {
    name,
    pm_id: pmId,
    pid,
    pm2_env: {
      ...PM2_LOG_WRITER_CONFIGURATION,
      ...pm2RestartPolicy(generation.process.restart),
      DEVKIT_RELEASE_SHA: context.sha,
      DEVKIT_RELEASE_ROOT: context.releaseRoot,
      DEVKIT_RELEASE_STATE_ROOT: context.stateRoot,
      RUNTIME_DATA_ROOT: context.stateRoot,
      args: launch.args,
      exec_interpreter: launch.interpreter,
      exec_mode: 'fork_mode',
      node_args: launch.interpreterArgs,
      status,
      restart_time: 0,
      pm_uptime: 1000,
      pm_cwd: generation.boot.cwd,
      pm_exec_path: launch.script,
      pm_out_log_path: path.join(context.stateRoot, generation.process.logs.out),
      pm_err_log_path: path.join(context.stateRoot, generation.process.logs.error),
      pm_log_path: path.join(context.stateRoot, generation.process.logs.combined),
    },
  };
}

export function makeStopRow(
  context: ReleaseProcessContext,
  name: string,
  pmId: number,
  pid: number,
  status = 'online',
): Pm2StopRow {
  return Pm2StopRowSchema.parse(makePm2Row(context, name, pmId, pid, status));
}

export async function preparePm2Release(input: {
  project: ReleaseProject;
  baseOptions: Awaited<ReturnType<typeof createReleaseFixture>>['options'];
  sha: string;
  previousSha: string | null;
  processNames: string[];
}) {
  const sortedNames = [...input.processNames].sort();
  const plan = ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'full',
    reason: 'ordinary release activation',
    changedPaths: ['build-output'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: ['fixture'],
    gates: [],
    builds: [],
    outputs: sortedNames.map((name) => `${name}.js`),
    reusedOutputs: [],
    processes: sortedNames,
    processOutputs: Object.fromEntries(sortedNames.map((name) => [name, [`${name}.js`]])),
    probes: [],
    databaseImpact: false,
  });
  const options = ReleaseOptionsSchema.parse({
    ...input.baseOptions,
    sha: input.sha,
    command: 'deploy',
    processMode: 'supervisor',
    project: input.project,
    plan,
  });
  const layout = createReleaseLayout(options);
  await prepareDeclaredReleaseRoot(layout.releaseRoot);
  for (const name of sortedNames) {
    await writeFile(
      path.join(layout.releaseRoot, `${name}.js`),
      `// ${name} ${input.sha}\n`,
    );
  }
  const context: ReleaseProcessContext = {
    project: input.project,
    sha: input.sha,
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    currentLink: layout.currentLink,
    nodeProfileFile: options.nodeProfileFile,
  };
  await writeReleaseMetadata(
    layout,
    ReleaseMetadataSchema.parse({
      sha: input.sha,
      subject: 'activation test fixture',
      runtime: { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) },
      runtimeGenerations: Object.fromEntries(
        sortedNames.map((name) => [name, createRuntimeGeneration(context, name)]),
      ),
      preparedAt: new Date().toISOString(),
      previousSha: input.previousSha,
      activatedAt: null,
      processActivation: null,
      logOffsets: null,
      preflightProbes: {},
      gateEvidence: { mode: 'executed', reason: 'test metadata', gates: [] },
    }),
  );
  const bindings: Record<string, ReleaseProcessBinding> = Object.fromEntries(
    await Promise.all(
      sortedNames.map(async (name) => [
        name,
        {
          sha: input.sha,
          releaseRoot: layout.releaseRoot,
          outputs: await hashOutputTrees(layout.releaseRoot, [`${name}.js`], {
            project: input.project,
          }),
          runtimeGeneration: createRuntimeGeneration(context, name),
        },
      ]),
    ),
  );
  return { options, layout, context, bindings };
}

export async function setupOrdinaryPm2Activation(
  pm2Dir: string,
  input: {
    writeErrorOnDelete?: string;
    writeErrorOnStart?: string;
  },
) {
  const fixture = await createReleaseFixture();
  const pm2HomeDir = path.join(pm2Dir, 'pm2-home');
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  await mkdir(path.join(stateRoot, 'runtime'), { recursive: true });
  const errorLogFile = path.join(stateRoot, 'logs/error.log');
  await writeFile(errorLogFile, '');
  const project = defineReleaseProject({
    ...fixture.project,
    processSupervisor: createPm2Supervisor({}),
    processActivation: { targetBindingStrategy: 'disruptive' },
    processes: [
      {
        name: 'fixture-api',
        cwd: '.',
        executable: 'fixture-api.js',
        outputs: ['fixture-api.js'],
        interpreter: process.execPath,
        stateRootEnv: ['RUNTIME_DATA_ROOT'],
        logs: {
          out: 'logs/out.log',
          error: 'logs/error.log',
          combined: 'logs/combined.log',
        },
      },
    ],
  });
  const previous = await preparePm2Release({
    project,
    baseOptions: fixture.options,
    sha: oldSha,
    previousSha: null,
    processNames: ['fixture-api'],
  });
  const candidate = await preparePm2Release({
    project,
    baseOptions: fixture.options,
    sha: newSha,
    previousSha: oldSha,
    processNames: ['fixture-api'],
  });
  await symlink(previous.layout.releaseRoot, previous.layout.currentLink);
  const stateFile = path.join(pm2Dir, 'rows.json');
  const callsFile = path.join(pm2Dir, 'calls.jsonl');
  await writeFile(
    stateFile,
    JSON.stringify([makePm2Row(previous.context, 'fixture-api', 0, 1001)]),
  );
  await installFakePm2(pm2Dir, { stateFile, callsFile, errorLogFile, ...input });
  return { pm2Dir, pm2HomeDir, errorLogFile, candidate };
}
