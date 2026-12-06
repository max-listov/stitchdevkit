import type { z } from 'zod';
import { BuildClassSchema } from './build-resource-class.ts';
import type { BuildResourcePolicy } from './build-resource-policy.ts';

/** A command may narrow its class ceilings, never its shared reservation or lease. */
export const BuildResourceLimitsSchema = BuildClassSchema.pick({
  memoryMb: true,
  cpuPercent: true,
  tasksMax: true,
})
  .partial()
  .refine((limits) => Object.values(limits).some((value) => value !== undefined), {
    error: 'build-resource-limits-empty',
  });

export type BuildResourceLimits = z.infer<typeof BuildResourceLimitsSchema>;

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
