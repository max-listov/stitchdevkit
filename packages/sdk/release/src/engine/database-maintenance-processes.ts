import { getReleaseProcesses } from '../contract/project.ts';
import type { ReleaseActivationAttempt } from '../managed-application/application-activation-attempt.ts';
import type { ReleaseProcessBinding } from '../process/process-binding.ts';
import { hashOutputTrees } from './candidate.ts';
import type { DatabaseMaintenanceEvidence } from './database-evidence-schema.ts';
import { createReleaseLayout } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { releaseProcessContextFor } from './release-process-context.ts';

/** What admission read before the window opened, handed to the quiescence inside it. */
export interface MaintenanceProcessAdmission {
  selectedProcesses: string[];
  bindings: Record<string, ReleaseProcessBinding>;
  admission: unknown;
}

/**
 * Read what stopping the predecessors needs, before the window opens: the candidate's bindings
 * (the sealed generations and the hashes of their output trees) and the supervisor's own reading
 * of the rows it will stop. Nothing changes; `null` for a supervisor that observes no quiesce.
 */
export async function admitMaintenanceProcesses(
  options: ReleaseOptions,
  activation?: ReleaseActivationAttempt,
): Promise<MaintenanceProcessAdmission | null> {
  const supervisor = options.project.processSupervisor;
  if (!supervisor.quiesceMaintenance || !supervisor.admitMaintenance) return null;
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  const selectedProcesses =
    options.plan?.processes ??
    getReleaseProcesses(options.project).map((process) => process.name);
  const bindings: Record<string, ReleaseProcessBinding> = {};
  for (const name of selectedProcesses) {
    const generation = metadata.runtimeGenerations?.[name];
    if (!generation)
      throw new Error(`Maintenance candidate runtime generation is missing: ${name}`);
    bindings[name] = {
      sha: options.sha,
      releaseRoot: layout.releaseRoot,
      runtimeGeneration: generation,
      outputs: await hashOutputTrees(layout.releaseRoot, generation.process.outputs, {
        project: options.project,
      }),
    };
  }
  return {
    selectedProcesses,
    bindings,
    admission: await supervisor.admitMaintenance(
      releaseProcessContextFor(options, activation),
      {
        processes: [...(options.project.database?.maintenance?.processes ?? [])].sort(),
        selectedProcesses,
        bindings,
      },
    ),
  };
}

/** Use the sealed candidate's generations, never reconstruct them from the predecessor's declaration. */
export async function quiesceMaintenanceProcesses(
  options: ReleaseOptions,
  quiesce: () => Promise<void>,
  admitted: MaintenanceProcessAdmission | null,
  activation?: ReleaseActivationAttempt,
) {
  const supervisor = options.project.processSupervisor;
  if (!supervisor.quiesceMaintenance) {
    await quiesce();
    return undefined;
  }
  if (admitted === null)
    throw new Error(
      'Maintenance quiescence requires the admission read before the window',
    );
  return supervisor.quiesceMaintenance(releaseProcessContextFor(options, activation), {
    processes: [...(options.project.database?.maintenance?.processes ?? [])].sort(),
    selectedProcesses: admitted.selectedProcesses,
    bindings: admitted.bindings,
    admission: admitted.admission,
    quiesce,
  });
}

export async function assertMaintenanceProcessesQuiesced(
  options: ReleaseOptions,
  evidence: DatabaseMaintenanceEvidence,
  activation?: ReleaseActivationAttempt,
): Promise<void> {
  const supervisor = options.project.processSupervisor;
  if (!supervisor.quiesceMaintenance) return;
  if (!evidence.processQuiescence || !supervisor.assertMaintenanceQuiesced)
    throw new Error('Maintenance requires a completed supervisor quiescence proof');
  await supervisor.assertMaintenanceQuiesced(
    releaseProcessContextFor(options, activation),
    evidence.processQuiescence,
  );
}
