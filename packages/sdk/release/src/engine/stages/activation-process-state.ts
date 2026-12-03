import type { DeploymentRouteCheckpoint } from '../../node/route/schema.ts';
import { assertExactKeys } from '../../process/process-activation.ts';
import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../../process/process-binding.ts';
import { readDatabaseMaintenanceEvidence } from '../database-maintenance-state.ts';
import { createReleaseLayout } from '../layout.ts';
import { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { releaseProcessContextFor } from '../release-process-context.ts';
import type { ActivationAdmission, ActivationInternal } from './activation-admission.ts';

function quiescenceOf(
  maintenance: Awaited<ReturnType<typeof readDatabaseMaintenanceEvidence>>,
) {
  return maintenance?.status === 'migrated' ? maintenance.processQuiescence : undefined;
}

/** The supervisor's own account of the processes before the activation touches any of them. */
export interface ActivationProcessState {
  processContext: Parameters<
    ReleaseOptions['project']['processSupervisor']['inspect']
  >[0];
  before: Awaited<ReturnType<ReleaseOptions['project']['processSupervisor']['inspect']>>;
  maintenanceQuiescence: ReturnType<typeof quiescenceOf>;
  /** What the failed candidate recorded of the processes an automatic rollback restores. */
  recoverySnapshots: Record<string, ReleaseProcessSnapshot>;
  /**
   * The nginx bytes the failed candidate replaced, read from the candidate rather than derived from
   * the release being restored.
   *
   * The candidate is the one that overwrote them, so the candidate's metadata is where they are —
   * and re-deriving the previous release's routes from its own manifest would re-parse a retained
   * release with the candidate's schema, which is the reinterpretation this recovery path forbids
   * everywhere else. Taken from the read activation already performs: a second read of the same file
   * could only disagree with the first.
   */
  candidateRouteCheckpoints: readonly DeploymentRouteCheckpoint[];
  /** The bindings of the processes this activation leaves running where they are. */
  previousBindings: Record<string, ReleaseProcessBinding>;
}

export async function inspectActivationProcesses(
  options: ReleaseOptions,
  internal: ActivationInternal,
  admission: ActivationAdmission,
): Promise<ActivationProcessState> {
  const { activeSha, unselectedProcesses } = admission;
  const processContext = releaseProcessContextFor(options, internal.activation ?? null);
  const before = await options.project.processSupervisor.inspect(processContext);
  const maintenance = await readDatabaseMaintenanceEvidence(options);
  const maintenanceQuiescence = quiescenceOf(maintenance);
  if (maintenanceQuiescence) {
    const assertQuiesced = options.project.processSupervisor.assertMaintenanceQuiesced;
    if (!assertQuiesced)
      throw new Error('Supervisor cannot authenticate maintenance quiescence');
    await assertQuiesced(processContext, maintenanceQuiescence);
    for (const [name, entry] of Object.entries(maintenanceQuiescence.entries))
      before[name] = entry.snapshot;
  }
  let recoverySnapshots: Record<string, ReleaseProcessSnapshot> = {};
  let candidateRouteCheckpoints: readonly DeploymentRouteCheckpoint[] = [];
  if (internal.automaticRecovery && options.command === 'rollback' && activeSha) {
    const activeMetadata = await readReleaseMetadata(
      createReleaseLayout({ ...options, sha: activeSha }),
    );
    recoverySnapshots = activeMetadata.processActivation?.before ?? {};
    candidateRouteCheckpoints = activeMetadata.routeCheckpoints ?? [];
  }
  let previousBindings: Record<string, ReleaseProcessBinding> = {};
  if (activeSha && unselectedProcesses.length > 0) {
    const activeLayout = createReleaseLayout({ ...options, sha: activeSha });
    const activeMetadata = await readReleaseMetadata(activeLayout);
    if (!activeMetadata.processActivation) {
      throw new Error('Active release has no process activation evidence');
    }
    previousBindings = Object.fromEntries(
      unselectedProcesses.map((name) => {
        const binding = activeMetadata.processActivation?.bindings[name];
        if (!binding) throw new Error(`Skipped process has no binding: ${name}`);
        return [name, binding];
      }),
    );
    assertExactKeys('Previous process binding', unselectedProcesses, previousBindings);
  }
  return {
    processContext,
    before,
    maintenanceQuiescence,
    recoverySnapshots,
    candidateRouteCheckpoints,
    previousBindings,
  };
}
