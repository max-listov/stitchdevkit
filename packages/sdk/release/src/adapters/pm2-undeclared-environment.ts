import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../managed-application/application-activation-context.ts';
import type { ProcessActivationEvidence } from '../process/process-activation.ts';
import { exactEnvironment } from '../runtime/generation-read.ts';
import { PM2_CLI_ENVIRONMENT_NAMES } from '../supervisor/pm2-home.ts';
import { readPm2Environment } from './pm2-environment.ts';
import { readApps } from './pm2-inspection.ts';

/**
 * What PM2 writes into an app's `env` itself, beside a key named after the app: measured with
 * PM2 started from an empty environment and one declared variable. The child's `/proc` environment
 * also carries every scalar of `pm2_env`, which changes with PM2's version, so `env` is what is read.
 */
const PM2_OWN_ENVIRONMENT = [
  'PM2_INTERACTOR_PROCESSING',
  'PM2_JSON_PROCESSING',
  'PM2_USAGE',
  'PWD',
  'unique_id',
];

/**
 * The environment names each activated PM2 process carries that its generation did not declare,
 * by process; a process with none is absent. Names only: the values may be secrets.
 *
 * The engine starts `pm2` with `PATH`, `HOME` and `PM2_HOME` alone, so a process started by a
 * release carries nothing else. One that was only reloaded keeps what an earlier start merged
 * from an operator's shell (PM2 merges, it does not remove) until it is started afresh.
 */
export async function observeUndeclaredPm2Environment(
  context: ReleaseProcessContext,
  input: {
    evidence: ProcessActivationEvidence;
    privateEnvironmentNames: readonly string[];
  },
): Promise<Record<string, string[]>> {
  const { evidence, privateEnvironmentNames } = input;
  const apps = await readApps(context.project);
  const undeclared: Record<string, string[]> = {};
  for (const [name, binding] of Object.entries(evidence.bindings)) {
    const app = apps.find((candidate) => candidate.name === name);
    if (!app) continue;
    const extra = undeclaredPm2EnvironmentNames({
      name,
      declared: [
        ...Object.keys(await exactEnvironment(context, name, binding)),
        ...privateEnvironmentNames,
      ],
      environment: readPm2Environment(app.pm2_env.env ?? {}),
    });
    if (extra.length > 0) undeclared[name] = extra;
  }
  return undeclared;
}

/** The names in an app's PM2 `env` that neither its generation, the engine nor PM2 put there. */
export function undeclaredPm2EnvironmentNames(input: {
  name: string;
  declared: readonly string[];
  environment: Readonly<Record<string, string>>;
}): string[] {
  const expected = new Set([
    ...input.declared,
    ...PM2_CLI_ENVIRONMENT_NAMES,
    APPLICATION_ACTIVATION_CONTEXT_ENV,
    ...PM2_OWN_ENVIRONMENT,
    input.name,
  ]);
  return Object.keys(input.environment)
    .filter((key) => !expected.has(key))
    .sort();
}
