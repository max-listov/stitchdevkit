import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import { getReleaseProcesses } from '../../contract/project.ts';
import { readDatabaseMaintenanceEvidence } from '../database-maintenance-state.ts';
import { createReleaseLayout, ensureReleaseDirectories } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { assertPrivateEnvironmentAdmitted } from '../private-environment-admission.ts';
import { readReleasePrivateEnvironment } from '../release-binding.ts';
import { releaseProcessContextFor } from '../release-process-context.ts';
import type { ReleaseStage } from '../schema-core.ts';
import { measureStageOperation } from '../stage-operations.ts';
import type { ReleaseRunContext } from './context.ts';
import { runStage } from './stage-runner.ts';

/**
 * The registered processes this release stops itself: its selected ones, unless an open maintenance
 * window already stopped them under its own quiescence proof, which the activation adopts instead.
 */
async function processesThisReleaseStops(options: ReleaseOptions): Promise<string[]> {
  const maintenance = await readDatabaseMaintenanceEvidence(options);
  if (
    maintenance &&
    maintenance.status !== 'exited' &&
    maintenance.status !== 'recovered'
  )
    return [];
  return (
    options.plan?.processes ?? getReleaseProcesses(options.project).map((one) => one.name)
  );
}

/**
 * The run's private runtime snapshot: read by the first runtime stage, held by the run after it.
 *
 * What can refuse the private values refuses here, inside that first stage: the file itself (a
 * regular file with mode `0600`, read by the application's grammar, that sets no engine-reserved
 * name; the release directories and a project's empty file are made first, because they are where
 * it lives), its values against the project declaration and the supervisor's own reading of it
 * (`assertPrivateEnvironmentAdmitted`, for a release that switches), and what the supervisor
 * would refuse at activation (`assertActivatable`): storage it cannot close before it receives the
 * values, a predecessor it could not stop. A refusal at the activation itself would arrive after
 * the database had already moved.
 */
async function admitReleaseRuntime(
  context: ReleaseRunContext,
): Promise<PrivateRuntimeEnvironment> {
  if (context.privateEnvironment) return context.privateEnvironment;
  const { options } = context;
  /* A step of the stage that asked first: its time used to read as that stage's `unnamed`. */
  const privateEnvironment = await measureStageOperation(
    'runtime-admission',
    async () => {
      await ensureReleaseDirectories(createReleaseLayout(options));
      const read = await readReleasePrivateEnvironment(options);
      await assertPrivateEnvironmentAdmitted(options, read);
      if (options.processMode === 'supervisor')
        await options.project.processSupervisor.assertActivatable?.(
          releaseProcessContextFor(options),
          { stopping: await processesThisReleaseStops(options) },
        );
      return read;
    },
  );
  context.privateEnvironment = privateEnvironment;
  return privateEnvironment;
}

/**
 * Runs one stage that does runtime work. Its action receives the run's private snapshot, and
 * this is the only way a stage comes by one: a runtime stage cannot run before the run is
 * admitted, and a refusal of the admission is the failure of the stage that asked first. Every
 * route's first stage after `sync` is a runtime stage, so the admission precedes host
 * preparation, the build, content, a migration, a seed and an activation alike.
 */
export function runRuntimeStage<T>(
  context: ReleaseRunContext,
  name: ReleaseStage,
  label: string,
  action: (privateEnvironment: PrivateRuntimeEnvironment) => Promise<T>,
): Promise<T> {
  return runStage(context, name, label, async () =>
    action(await admitReleaseRuntime(context)),
  );
}
