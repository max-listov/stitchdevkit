import { z } from 'zod';
import type { DevStandRole } from './contract.ts';

const DEPENDENCY_ROLE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * What a role waits for of a role it depends on before it starts: that its process is started,
 * that it is healthy (its readiness check passed, or its handshake was received; a role with
 * neither is healthy once started), or that it ran to the end with exit status 0 — the one
 * condition a job role (`job`) answers.
 */
export const DevStandDependencyConditionSchema = z.enum([
  'started',
  'healthy',
  'completed-successfully',
]);
export type DevStandDependencyCondition = z.infer<
  typeof DevStandDependencyConditionSchema
>;

const DependencyRoleSchema = z
  .string()
  .regex(DEPENDENCY_ROLE_PATTERN, 'dependsOn names a role id');

/**
 * One dependency of a role. A bare role id waits for the condition the depended-on role answers
 * by default: `completed-successfully` of a job, `healthy` of anything else, which is what a bare
 * id always meant (the next role started once the one before passed its readiness check).
 */
export const DevStandDependencySchema = z.union([
  DependencyRoleSchema.transform((role) => ({ role })),
  z.strictObject({
    role: DependencyRoleSchema,
    condition: DevStandDependencyConditionSchema.optional(),
  }),
]);
export type DevStandDependency = z.infer<typeof DevStandDependencySchema>;

/**
 * A role that runs to its end, as a migration or a seed does: `Type=oneshot` with
 * `RemainAfterExit=yes`, so systemd keeps its success as the unit's state until the stand goes
 * down, and `timeoutMs` bounds the run.
 */
export const DevStandJobSchema = z.strictObject({
  timeoutMs: z.number().int().min(1_000).max(3_600_000).default(600_000),
});

/** The role ids a role depends on, in its declared order. */
export function dependencyRoleIds(role: Pick<DevStandRole, 'dependsOn'>): string[] {
  return (role.dependsOn ?? []).map((dependency) => dependency.role);
}

/** The condition a dependency waits for, once the role it names is known. */
export function dependencyCondition(
  dependency: DevStandDependency,
  target: Pick<DevStandRole, 'job'>,
): DevStandDependencyCondition {
  if ('condition' in dependency && dependency.condition !== undefined)
    return dependency.condition;
  return target.job !== undefined ? 'completed-successfully' : 'healthy';
}

type RoleIssue = { path: (string | number)[]; message: string };

/** Fields only a process that keeps running has, each with what a job does instead. */
const CONTINUOUS_ONLY_FIELDS: ReadonlyArray<readonly [keyof DevStandRole, string]> = [
  ['readiness', 'readiness: a job is ready when it exits 0'],
  ['handshake', 'a handshake: a job reports its end by exiting'],
  ['restart', 'restart: a job that fails stops the stand coming up'],
  ['restartSec', 'restartSec: a job that fails stops the stand coming up'],
  ['restartBackoff', 'restartBackoff: a job that fails stops the stand coming up'],
  [
    'schedule',
    'a schedule: a job runs when the stand comes up, a schedule runs on its timer',
  ],
];

/**
 * What a stand may not say about its job roles and its conditions, by name: a field a job has no
 * use for, and a condition the role it names cannot answer (a job is never `started` or `healthy`
 * for long enough to wait on, a continuous role never completes).
 */
export function dependencyIssues(roles: readonly DevStandRole[]): RoleIssue[] {
  const issues: RoleIssue[] = [];
  const byId = new Map(roles.map((role) => [role.id, role]));
  for (const [index, role] of roles.entries()) {
    if (role.job !== undefined)
      for (const [field, why] of CONTINUOUS_ONLY_FIELDS)
        if (role[field] !== undefined)
          issues.push({
            path: ['roles', index, field],
            message: `role "${role.id}" is a job and declares ${why}`,
          });
    if (role.job !== undefined && role.memoryPause.mode === 'pausable')
      issues.push({
        path: ['roles', index, 'memoryPause', 'mode'],
        message: `role "${role.id}" is a job and is pausable: a pause stops its unit and the return runs the job again; declare memoryPause.mode 'keep'`,
      });
    for (const [depIndex, dependency] of (role.dependsOn ?? []).entries()) {
      const target = byId.get(dependency.role);
      if (target === undefined || !('condition' in dependency)) continue;
      const condition = dependency.condition;
      if (condition === undefined) continue;
      const isJob = target.job !== undefined;
      if (isJob !== (condition === 'completed-successfully'))
        issues.push({
          path: ['roles', index, 'dependsOn', depIndex, 'condition'],
          message: isJob
            ? `role "${role.id}" waits for job "${target.id}" to be ${condition}; a job is waited on until it is completed-successfully`
            : `role "${role.id}" waits for "${target.id}" to be completed-successfully, which only a job role does`,
        });
    }
  }
  return issues;
}
