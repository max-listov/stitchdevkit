import { realpath } from 'node:fs/promises';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseEnvironmentNames } from '../contract/release-environment-prefix.ts';
import { runStageCommand } from '../engine/command.ts';
import { parsePm2Jlist } from '../foreign-text/pm2.ts';
import {
  type ReleaseProcessBinding,
  type ReleaseProcessSnapshot,
  ReleaseProcessSnapshotSchema,
  unixEpochStartTime,
} from '../process/process-binding.ts';
import { captureGenerationEnvironment } from '../runtime/generation.ts';
import type { RuntimeGeneration } from '../runtime/generation-contract.ts';
import {
  readBoundGeneration,
  readRuntimeGeneration,
} from '../runtime/generation-read.ts';
import {
  isCanonicalPm2App,
  type Pm2App,
  parseManagedPm2Apps,
  pm2ReleaseBinding,
} from './pm2-definition.ts';
import { pm2JlistCommand } from './pm2-jlist-command.ts';
import { pm2Entry } from './pm2-launch.ts';
import { assertPm2OsIdentity } from './pm2-os-identity.ts';
import {
  assertBindingPaths,
  assertSnapshotBinding,
} from './process-binding-assertions.ts';

export async function readApps(project: ReleaseProject): Promise<Pm2App[]> {
  const output = await runStageCommand(
    pm2JlistCommand({ cwd: '/', env: { PATH: Bun.env.PATH } }),
  );
  const raw = parsePm2Jlist(output.stdout);
  return parseManagedPm2Apps(project, raw);
}

/**
 * The proven binding environment, with the identity file the process carries when its
 * generation keeps no record of one.
 */
function withObservedIdentityFile(
  generation: RuntimeGeneration,
  proven: Record<string, string>,
  app: Pm2App,
  prefix: string,
): Record<string, string> {
  const identityKey = releaseEnvironmentNames(prefix).identityFile;
  const identityFile = app.pm2_env[identityKey];
  if (
    generation.managedIdentity ||
    proven[identityKey] !== undefined ||
    typeof identityFile !== 'string' ||
    identityFile.length === 0
  )
    return proven;
  return { ...proven, [identityKey]: identityFile };
}

async function snapshot(
  context: ReleaseProcessContext,
  app: Pm2App,
  expected?: ReleaseProcessBinding,
): Promise<ReleaseProcessSnapshot | null> {
  const releaseBinding = pm2ReleaseBinding(app);
  if (!releaseBinding) return null;
  const priorReleasePrefix = releaseBinding.canonical ? undefined : releaseBinding.prefix;
  const actualBinding: ReleaseProcessBinding = {
    sha: releaseBinding.sha,
    releaseRoot: releaseBinding.releaseRoot,
    outputs: {},
  };
  const { generation, bindingEnvironment } = await readBoundGeneration(
    context,
    app.name,
    actualBinding,
    expected,
    priorReleasePrefix ? { priorReleasePrefix } : undefined,
  );
  actualBinding.runtimeGeneration = generation;
  /*
   * The snapshot records the bindings the process actually carries, judged against the ones its
   * record proves; private file values never become bindings. A release identity file is a binding
   * value of its own: a generation that does not manage it has no record of it, so the process
   * names it, and the contract accepts only one bounded file inside that very release.
   */
  const proven = withObservedIdentityFile(
    generation,
    bindingEnvironment,
    app,
    releaseBinding.prefix,
  );
  const releaseEnvironment = captureGenerationEnvironment(
    context,
    generation,
    Object.fromEntries(
      Object.entries(proven).filter(([name, value]) => app.pm2_env[name] === value),
    ),
    priorReleasePrefix ? { allowPriorReleasePrefix: true } : undefined,
  );
  actualBinding.releaseEnvironment = proven;
  if (generation.process.osIdentity && app.pid > 0 && app.pm2_env.status === 'online')
    await assertPm2OsIdentity(app.pid, generation.process.osIdentity);
  return ReleaseProcessSnapshotSchema.parse({
    pid: app.pid,
    restartCount: app.pm2_env.restart_time,
    startedAt: app.pm2_env.pm_uptime,
    startTime: unixEpochStartTime(app.pm2_env.pm_uptime),
    status: app.pm2_env.status,
    cwd: app.pm2_env.pm_cwd,
    executable: pm2Entry(app.pm2_env, generation.boot),
    releaseSha: releaseBinding.sha,
    releaseRoot: releaseBinding.releaseRoot,
    runtimeGeneration: generation,
    releaseEnvironment,
    definitionCanonical: isCanonicalPm2App(context, app, actualBinding),
  });
}

export async function snapshots(
  context: ReleaseProcessContext,
  apps: Pm2App[],
  expected?: Readonly<Record<string, ReleaseProcessBinding>>,
): Promise<Record<string, ReleaseProcessSnapshot>> {
  const entries = await Promise.all(
    apps.map(async (app): Promise<[string, ReleaseProcessSnapshot] | null> => {
      const value = await snapshot(context, app, expected?.[app.name]);
      return value ? [app.name, value] : null;
    }),
  );
  return Object.fromEntries(entries.flatMap((entry) => (entry ? [entry] : [])));
}

export async function assertCanonicalRuntimeBinding(
  context: ReleaseProcessContext,
  app: Pm2App | undefined,
  value: ReleaseProcessSnapshot | undefined,
  binding: ReleaseProcessBinding,
): Promise<ReleaseProcessSnapshot> {
  if (!app) throw new Error('Process is not registered');
  const provedBinding = {
    ...binding,
    runtimeGeneration:
      binding.runtimeGeneration ??
      (await readRuntimeGeneration(context, app.name, binding)),
  };
  assertSnapshotBinding(app.name, value, provedBinding);
  if (!value) throw new Error(`Process snapshot is missing: ${app.name}`);
  if (
    (!provedBinding.releaseEnvironment && !value.definitionCanonical) ||
    !isCanonicalPm2App(context, app, provedBinding)
  ) {
    throw new Error(`Process has non-canonical runtime binding: ${app.name}`);
  }
  assertBindingPaths({
    name: app.name,
    cwd: await realpath(app.pm2_env.pm_cwd),
    executable: await realpath(
      pm2Entry(app.pm2_env, provedBinding.runtimeGeneration.boot),
    ),
    releaseRoot: provedBinding.releaseRoot,
  });
  return provedBinding.releaseEnvironment
    ? { ...value, definitionCanonical: true }
    : value;
}
