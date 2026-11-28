import { z } from 'zod';
import type { ReleaseProbe } from '../../contract/adapters.ts';
import { readProductionRuntimeManifestSource } from '../../runtime/manifest.ts';
import type { ReleaseLayout } from '../layout.ts';

/*
 * Only the probe ids, read loosely: the retained manifest was written by an
 * earlier release, possibly under an older schema, and nothing else in it is
 * needed to know what that release promised.
 */
const RetainedProbeIdsSchema = z
  .object({
    targets: z.array(z.object({ probes: z.array(z.string()).default([]) }).loose()),
  })
  .loose();

/**
 * The probes a rollback runs against the release it returns to.
 *
 * A rollback verifies with the candidate's declaration, and a candidate's probe
 * states what the candidate promises. Run against the retained release it
 * asks something that release never claimed: a candidate whose health probe
 * expects a renamed application id failed every rollback to the release before
 * the rename, while that release was up and answering as it always had. The
 * retained runtime manifest names the probes that release's targets declared;
 * those run, with every dependency they still have, and the rest are not its
 * promise. A retained release without a readable manifest keeps every probe —
 * nothing narrower is known about it.
 */
export async function selectRollbackProbes(
  layout: ReleaseLayout,
  probes: readonly ReleaseProbe[],
): Promise<ReleaseProbe[]> {
  const source = await readProductionRuntimeManifestSource(layout);
  if (source === null) return [...probes];
  const manifest = RetainedProbeIdsSchema.safeParse(JSON.parse(source));
  if (!manifest.success) return [...probes];
  const declared = new Set(manifest.data.targets.flatMap((target) => target.probes));
  let selected = probes.filter((probe) => declared.has(probe.id));
  /* A probe whose dependency is not run cannot be ordered after it, so it is not run either. */
  for (;;) {
    const ids = new Set(selected.map((probe) => probe.id));
    const kept = selected.filter((probe) =>
      (probe.dependsOn ?? []).every((dependency) => ids.has(dependency)),
    );
    if (kept.length === selected.length) return kept;
    selected = kept;
  }
}
