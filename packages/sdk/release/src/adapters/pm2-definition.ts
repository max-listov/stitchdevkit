import path from 'node:path';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { GitShaSchema } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { getReleaseProcesses, type ReleaseProject } from '../contract/project.ts';
import {
  type ObservedReleaseBinding,
  readObservedReleaseBinding,
  readPriorReleaseEnvironmentPrefix,
} from '../contract/release-environment-prefix.ts';
import type { ReleaseProcessBinding } from '../process/process-binding.ts';
import {
  assertRuntimeGeneration,
  createRuntimeGeneration,
  generationEnvironment,
} from '../runtime/generation.ts';
import { pm2Launch } from './pm2-launch.ts';
import { hasCanonicalPm2LogWriter } from './pm2-log-writer.ts';
import { pm2RestartPolicy } from './pm2-restart-policy.ts';

const Pm2EnvironmentSchema = z.looseObject({
  args: z.array(z.string()).optional(),
  uid: z.union([z.number().int(), z.string()]).optional(),
  gid: z.union([z.number().int(), z.string()]).optional(),
  exec_interpreter: z.string().optional(),
  exec_mode: z.string().optional(),
  kill_timeout: z.number().optional(),
  log_date_format: z.string().optional(),
  time: z.boolean().optional(),
  log_type: z.string().optional(),
  node_args: z.union([z.string(), z.array(z.string())]).optional(),
  status: z.string(),
  restart_time: z.number(),
  pm_uptime: z.number(),
  pm_cwd: z.string(),
  pm_exec_path: z.string(),
  pm_out_log_path: z.string(),
  pm_err_log_path: z.string(),
  pm_log_path: z.string(),
});

const EngineBoundPm2AppSchema = z.object({
  name: z.string(),
  pm_id: z.number().int().nonnegative().optional(),
  pid: z.number(),
  pm2_env: Pm2EnvironmentSchema.extend({
    DEVKIT_RELEASE_SHA: GitShaSchema,
    DEVKIT_RELEASE_ROOT: absolutePath('PM2 release root must be absolute'),
  }),
});

const PriorEngineBoundPm2AppSchema = z.object({
  name: z.string(),
  pm_id: z.number().int().nonnegative().optional(),
  pid: z.number(),
  pm2_env: Pm2EnvironmentSchema.extend({
    DEVKIT_RELEASE_SHA: z.undefined().optional(),
    DEVKIT_RELEASE_ROOT: z.undefined().optional(),
  }),
});

const UnboundPm2AppSchema = z.object({
  name: z.string(),
  pm_id: z.number().int().nonnegative().optional(),
  pid: z.number(),
  pm2_env: Pm2EnvironmentSchema.extend({
    pm_log_path: z.string().optional(),
    DEVKIT_RELEASE_SHA: z.undefined().optional(),
    DEVKIT_RELEASE_ROOT: z.undefined().optional(),
  }),
});

type EngineBoundPm2App = {
  name: string;
  pm_id?: number | undefined;
  pid: number;
  pm2_env: z.infer<typeof Pm2EnvironmentSchema> & {
    DEVKIT_RELEASE_SHA?: string | undefined;
    DEVKIT_RELEASE_ROOT?: string | undefined;
  };
};
export type Pm2App = EngineBoundPm2App | z.infer<typeof UnboundPm2AppSchema>;

/** Read canonical or complete prior-prefix release binding metadata from a PM2 row. */
export function pm2ReleaseBinding(app: Pm2App): ObservedReleaseBinding | null {
  return readObservedReleaseBinding(app.pm2_env);
}

export function isEngineBoundPm2App(app: Pm2App): app is EngineBoundPm2App {
  return pm2ReleaseBinding(app) !== null;
}

const NamedPm2RecordSchema = z.looseObject({ name: z.string() });

export function parseManagedPm2Apps(project: ReleaseProject, raw: unknown): Pm2App[] {
  const managedNames = new Set(
    getReleaseProcesses(project).map((process) => process.name),
  );
  const apps = z
    .array(NamedPm2RecordSchema)
    .parse(raw)
    .filter((app) => managedNames.has(app.name));
  const seen = new Set<string>();
  for (const app of apps) {
    if (seen.has(app.name)) throw new Error(`Duplicate managed PM2 process: ${app.name}`);
    seen.add(app.name);
  }
  return apps.map((app) => {
    const envelope = z.object({ pm2_env: z.looseObject({}) }).parse(app);
    const hasSha = envelope.pm2_env.DEVKIT_RELEASE_SHA !== undefined;
    const hasRoot = envelope.pm2_env.DEVKIT_RELEASE_ROOT !== undefined;
    if (hasSha !== hasRoot) {
      throw new Error(
        `Partial DevKit release binding metadata on PM2 process: ${app.name}`,
      );
    }
    if (hasSha) return EngineBoundPm2AppSchema.parse(app);
    return readPriorReleaseEnvironmentPrefix(envelope.pm2_env) !== null
      ? PriorEngineBoundPm2AppSchema.parse(app)
      : UnboundPm2AppSchema.parse(app);
  });
}

function expectedDefinition(
  context: ReleaseProcessContext,
  processName: string,
  binding: ReleaseProcessBinding,
  allowPriorReleasePrefix = false,
) {
  const generation = binding.runtimeGeneration
    ? assertRuntimeGeneration(
        binding.runtimeGeneration,
        processName,
        binding,
        context.stateRoot,
      )
    : createRuntimeGeneration(
        { ...context, sha: binding.sha, releaseRoot: binding.releaseRoot },
        processName,
      );
  const releaseProcess = generation.process;
  return {
    ...generation.boot,
    stateEnvironment: generationEnvironment(
      context,
      processName,
      binding,
      allowPriorReleasePrefix ? { allowPriorReleasePrefix: true } : undefined,
    ),
    stopTimeoutMs: releaseProcess.stopTimeoutMs,
    restart: pm2RestartPolicy(releaseProcess.restart),
    osIdentity: releaseProcess.osIdentity,
    outLog: path.join(context.stateRoot, releaseProcess.logs.out),
    errorLog: path.join(context.stateRoot, releaseProcess.logs.error),
    combinedLog: path.join(context.stateRoot, releaseProcess.logs.combined),
  };
}

export function hasProvenPm2BootDefinition(
  context: ReleaseProcessContext,
  app: Pm2App,
  binding: ReleaseProcessBinding = {
    sha: context.sha,
    releaseRoot: context.releaseRoot,
    outputs: {},
  },
): boolean {
  const appBinding = pm2ReleaseBinding(app);
  if (!appBinding) return false;
  const allowPrior =
    !appBinding.canonical &&
    binding.releaseEnvironment !== undefined &&
    readPriorReleaseEnvironmentPrefix(binding.releaseEnvironment) === appBinding.prefix;
  if (!appBinding.canonical && !allowPrior) return false;
  const definition = expectedDefinition(context, app.name, binding, allowPrior);
  const launch = pm2Launch(definition);
  /* PM2 keeps a value an ecosystem file wrote as a number as that number: compare its text. */
  const stateEnvironmentMatches = Object.entries(definition.stateEnvironment).every(
    ([name, value]) => {
      const reported = Reflect.get(app.pm2_env, name);
      return (typeof reported === 'number' ? String(reported) : reported) === value;
    },
  );
  return (
    app.pm2_env.pm_cwd === definition.cwd &&
    (!definition.osIdentity ||
      (app.pm2_env.uid === definition.osIdentity.uid &&
        app.pm2_env.gid === definition.osIdentity.gid)) &&
    app.pm2_env.pm_exec_path === launch.script &&
    stateEnvironmentMatches &&
    (app.pm2_env.exec_interpreter === launch.interpreter ||
      (definition.interpreterCommand !== undefined &&
        app.pm2_env.exec_interpreter === definition.interpreterCommand)) &&
    JSON.stringify(
      app.pm2_env.node_args === undefined
        ? []
        : typeof app.pm2_env.node_args === 'string'
          ? app.pm2_env.node_args.trim().split(/\s+/)
          : app.pm2_env.node_args,
    ) === JSON.stringify(launch.interpreterArgs) &&
    JSON.stringify(app.pm2_env.args ?? []) === JSON.stringify(launch.args) &&
    (definition.stopTimeoutMs === undefined ||
      (app.pm2_env.kill_timeout !== undefined &&
        app.pm2_env.kill_timeout >= definition.stopTimeoutMs)) &&
    Object.entries(definition.restart).every(
      ([key, value]) => Reflect.get(app.pm2_env, key) === value,
    ) &&
    app.pm2_env.pm_out_log_path === definition.outLog &&
    app.pm2_env.pm_err_log_path === definition.errorLog &&
    app.pm2_env.pm_log_path === definition.combinedLog
  );
}

export function isCanonicalPm2App(
  context: ReleaseProcessContext,
  app: Pm2App,
  binding: ReleaseProcessBinding = {
    sha: context.sha,
    releaseRoot: context.releaseRoot,
    outputs: {},
  },
): boolean {
  return (
    hasProvenPm2BootDefinition(context, app, binding) &&
    hasCanonicalPm2LogWriter(app.pm2_env)
  );
}

export function isStructurallyCanonical(
  context: ReleaseProcessContext,
  app: Pm2App,
): boolean {
  const appBinding = pm2ReleaseBinding(app);
  if (!appBinding?.canonical) return false;
  const releaseProcess = getReleaseProcesses(context.project).find(
    (candidate) => candidate.name === app.name,
  );
  if (!releaseProcess) return false;
  const entry = path.join(appBinding.releaseRoot, releaseProcess.executable);
  /* Either launch form: a generation started as a command runs the interpreter with the entry. */
  const runsEntry =
    app.pm2_env.pm_exec_path === entry ||
    (releaseProcess.interpreter !== undefined &&
      app.pm2_env.pm_exec_path === releaseProcess.interpreter &&
      app.pm2_env.args?.[releaseProcess.interpreterArgs?.length ?? 0] === entry);
  return (
    hasCanonicalPm2LogWriter(app.pm2_env) &&
    app.pm2_env.pm_cwd === path.join(appBinding.releaseRoot, releaseProcess.cwd) &&
    runsEntry &&
    app.pm2_env.pm_out_log_path ===
      path.join(context.stateRoot, releaseProcess.logs.out) &&
    app.pm2_env.pm_err_log_path ===
      path.join(context.stateRoot, releaseProcess.logs.error) &&
    app.pm2_env.pm_log_path === path.join(context.stateRoot, releaseProcess.logs.combined)
  );
}
