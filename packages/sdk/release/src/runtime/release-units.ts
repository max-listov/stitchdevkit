import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/index.ts';
import type { ProductionRuntimeManifest } from '../contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';

/**
 * Loose projection of recorded unit digests from a retained manifest on disk.
 *
 * A retained release may carry retired top-level keys from an older DevKit schema;
 * rollback must still read its recorded unit digests without re-parsing the entire
 * manifest under the candidate's strict schema.
 */
const RecordedUnitsManifestSchema = z
  .object({
    targets: z.array(
      z
        .object({
          kind: z.string(),
          unit: z.string().optional(),
          operator: z
            .object({
              boot: z
                .object({
                  unitFragmentSha256: z.string(),
                  logLifecycle: z
                    .object({ policySha256: z.string().nullable().optional() })
                    .loose()
                    .nullable()
                    .optional(),
                })
                .loose()
                .nullable()
                .optional(),
              schedule: z
                .object({
                  unitFragmentSha256: z.string(),
                  timer: z.string(),
                  timerFragmentSha256: z.string(),
                })
                .loose()
                .nullable()
                .optional(),
            })
            .loose()
            .nullable()
            .optional(),
        })
        .loose(),
    ),
  })
  .loose();

/**
 * What a release recorded of the units it runs, when it was prepared: the digest of each unit file
 * it carries (`.release/systemd/<unit>`) and of its journal policy.
 *
 * The unit files are the release's own. Their text holds two kinds of lines: what the release
 * declares (its code, its process model, its roles), and what the DevKit version that prepared it
 * renders around them (the restart backoff, the sandbox, the defaults of its policy). A later
 * DevKit renders the second kind differently — every change of the renderer does — so a release
 * is not judged against what the running DevKit would write for it today: its declaration is
 * compared without the rendered digests, and its unit files are held to the digests it recorded.
 * A rollback then installs the units the release returned to ran with, whatever DevKit runs it.
 */
export interface RecordedReleaseUnit {
  readonly unit: string;
  readonly sha256: string;
  readonly logPolicySha256: string | null;
}

export function recordedReleaseUnits(
  manifest: ProductionRuntimeManifest,
): RecordedReleaseUnit[] {
  return manifest.targets.flatMap((target): RecordedReleaseUnit[] => {
    if (target.kind !== 'systemd') return [];
    const schedule = target.operator?.schedule;
    if (schedule)
      return [
        { unit: target.unit, sha256: schedule.unitFragmentSha256, logPolicySha256: null },
        {
          unit: schedule.timer,
          sha256: schedule.timerFragmentSha256,
          logPolicySha256: null,
        },
      ];
    if (!target.operator?.boot) return [];
    const boot = target.operator.boot;
    return [
      {
        unit: target.unit,
        sha256: boot.unitFragmentSha256,
        logPolicySha256: boot.logLifecycle?.policySha256 ?? null,
      },
    ];
  });
}

/** The recorded units of the release at `releaseRoot`; `null` for a release that has no manifest. */
export async function readRecordedReleaseUnits(
  releaseRoot: string,
): Promise<RecordedReleaseUnit[] | null> {
  let source: string;
  try {
    source = await readFile(
      path.join(releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
      'utf8',
    );
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const parsed = RecordedUnitsManifestSchema.parse(JSON.parse(source));
  return parsed.targets.flatMap((target): RecordedReleaseUnit[] => {
    if (target.kind !== 'systemd' || !target.unit) return [];
    const schedule = target.operator?.schedule;
    if (schedule)
      return [
        { unit: target.unit, sha256: schedule.unitFragmentSha256, logPolicySha256: null },
        {
          unit: schedule.timer,
          sha256: schedule.timerFragmentSha256,
          logPolicySha256: null,
        },
      ];
    const boot = target.operator?.boot;
    if (!boot) return [];
    return [
      {
        unit: target.unit,
        sha256: boot.unitFragmentSha256,
        logPolicySha256: boot.logLifecycle?.policySha256 ?? null,
      },
    ];
  });
}

/**
 * `expected` with the digests the renderer produced replaced by the ones `recorded` holds for the
 * same target: what is left to compare is what the release declares.
 */
export function withRecordedRendering(
  expected: ProductionRuntimeManifest,
  recorded: ProductionRuntimeManifest,
): ProductionRuntimeManifest {
  const recordedBoot = new Map(
    recorded.targets.flatMap((target) =>
      target.kind === 'systemd' && target.operator?.boot
        ? [[target.id, target.operator.boot]]
        : [],
    ),
  );
  const recordedSchedule = new Map(
    recorded.targets.flatMap((target) =>
      target.kind === 'systemd' && target.operator?.schedule
        ? [[target.id, target.operator.schedule]]
        : [],
    ),
  );
  return {
    ...expected,
    targets: expected.targets.map((target) => {
      const schedule = target.kind === 'systemd' ? target.operator?.schedule : undefined;
      const keptSchedule = recordedSchedule.get(target.id);
      if (target.kind === 'systemd' && target.operator && schedule && keptSchedule)
        return {
          ...target,
          operator: {
            ...target.operator,
            schedule: {
              ...schedule,
              unitFragmentSha256: keptSchedule.unitFragmentSha256,
              timerFragmentSha256: keptSchedule.timerFragmentSha256,
            },
          },
        };
      const boot = target.kind === 'systemd' ? target.operator?.boot : undefined;
      const kept = recordedBoot.get(target.id);
      if (target.kind !== 'systemd' || !target.operator || !boot || !kept) return target;
      return {
        ...target,
        operator: {
          ...target.operator,
          boot: {
            ...boot,
            unitFragmentSha256: kept.unitFragmentSha256,
            ...(boot.logLifecycle && kept.logLifecycle
              ? {
                  logLifecycle: {
                    ...boot.logLifecycle,
                    policySha256: kept.logLifecycle.policySha256,
                  },
                }
              : {}),
          },
        },
      };
    }),
  };
}
