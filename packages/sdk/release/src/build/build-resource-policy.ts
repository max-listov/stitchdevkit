import path from 'node:path';
import { readNodeSettings } from '../node/settings/node-settings.ts';
import type { BuildResourcePolicy } from './build-resource-contract.ts';
import {
  type BuildResourceLimits,
  BuildResourceLimitsSchema,
} from './build-resource-limits.ts';

/**
 * What this node allows a build to consume, or `null` on a node that sets nothing. A value that
 * cannot be read is an error rather than silence: a malformed budget and an absent one mean opposite
 * things to whoever is about to build.
 */
export function readBuildResourcePolicy(profileFile: string): BuildResourcePolicy | null {
  return (
    readNodeSettings(
      path.dirname(profileFile),
      (settings) => settings['build-resources'],
    ) ?? null
  );
}

/**
 * What must be free for a build of this class to start.
 *
 * The class is not decoration here: `MemoryMax` on the scope is the class
 * ceiling, so a command in a 256 MiB class cannot reach the node ceiling even
 * if the whole machine is idle. Asking it to wait for the node number was
 * asking for memory it is forbidden to use — one mechanism answering the same
 * question two different ways. Measured at a consumer over three production
 * releases: sixteen to eighteen of twenty-three commands queued behind a floor
 * none of them could spend, 127, 278 and 169 seconds of waiting, the longest
 * single wait 42 seconds.
 *
 * The safety property is unchanged, because it was never about the ceiling: a
 * build is admitted only when the node keeps its serving reserve. What moves is
 * the build half of the sum, from "the heaviest build this node allows" to
 * "the heaviest build THIS command allows" — and a declared entry requirement
 * below the ceiling still caps it, so an operator who deliberately overcommits
 * keeps that intent.
 */
export function buildAdmissionFloorMb(
  policy: BuildResourcePolicy,
  resource: { memoryMb: number },
): number {
  const nodeEntry = policy.admitMemoryMb ?? policy.memoryMb;
  return Math.min(resource.memoryMb, nodeEntry) + policy.servingMemoryMb;
}

/**
 * How far a running build may exceed what was reserved for it to start.
 *
 * Zero unless the node deliberately declared an entry requirement below its
 * ceiling. Reported rather than inferred, because an operator reading a
 * refusal needs to know whether the serving reserve is a floor or a target.
 */
export function buildOvercommitMb(policy: BuildResourcePolicy): number {
  return policy.memoryMb - (policy.admitMemoryMb ?? policy.memoryMb);
}

export function resolveBuildResourceLimits(
  policy: BuildResourcePolicy,
  selectedClass?: string,
  limits?: BuildResourceLimits,
) {
  const className = selectedClass ?? policy.defaultClass;
  const resource = policy.classes[className];
  if (!resource) throw new Error(`build-resource-class-not-declared: ${className}`);
  if (limits === undefined) return { className, resource };
  const narrowed = BuildResourceLimitsSchema.parse(limits);
  for (const key of [
    'memoryMb',
    'cpuPercent',
    'tasksMax',
  ] satisfies (keyof BuildResourceLimits)[]) {
    const value = narrowed[key];
    if (value !== undefined && value > resource[key]) {
      throw new Error(
        `build-resource-limit-exceeds-class: ${className}.${key} ${value} > ${resource[key]}`,
      );
    }
  }
  return {
    className,
    resource: {
      ...resource,
      memoryMb: narrowed.memoryMb ?? resource.memoryMb,
      cpuPercent: narrowed.cpuPercent ?? resource.cpuPercent,
      tasksMax: narrowed.tasksMax ?? resource.tasksMax,
    },
  };
}
