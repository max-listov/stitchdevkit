import { z } from 'zod';
import { NodeDirectoryCapabilitySchema } from './node-directories.ts';
import { NodeSocketCapabilitySchema } from './node-sockets.ts';
import { RelativePathSchema } from './paths.ts';
import { ServiceUnitSchema } from './primitives.ts';
import { SystemdManagedPolicySchema } from './systemd-policy.ts';

/**
 * When a scheduled role runs: a calendar expression systemd reads (`OnCalendar=`, for example
 * `*-*-* 03:00:00` or `hourly`), or an interval (`everyMs`): a run as the role is armed, or one interval after boot, and then
 * one interval after each start.
 *
 * `catchUp` belongs to the calendar: a node that was down when an instant passed runs the role
 * once as it comes back (`Persistent=`). An interval names no instants, so there is nothing to
 * catch up, and it does not take the field.
 */
export const SystemdScheduleSchema = z
  .union([
    z.strictObject({
      calendar: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[^\n\r\0%]+$/, 'a calendar expression is one line without "%"'),
      catchUp: z.boolean().default(true),
    }),
    z.strictObject({ everyMs: z.number().int().min(1_000).max(31_536_000_000) }),
  ])
  .describe('systemd schedule');
export type SystemdSchedule = z.infer<typeof SystemdScheduleSchema>;

/**
 * A role that has no process between its runs: systemd starts it on its schedule as a `oneshot`
 * service, waits at most `timeoutMs` for it to end, and never starts it while it still runs.
 *
 * `verify: 'run-once'` runs it once when a release installs it, and a run that fails fails the
 * release; by default a release only arms the schedule.
 */
export const SystemdScheduledRunSchema = z.strictObject({
  schedule: SystemdScheduleSchema,
  timeoutMs: z.number().int().min(1_000).max(86_400_000),
  verify: z.enum(['none', 'run-once']).default('none'),
});
export type SystemdScheduledRun = z.infer<typeof SystemdScheduledRunSchema>;

const AccountSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/);

/**
 * How the engine installs one scheduled role: its service unit (`<name>.service`, a `oneshot`) and
 * the timer of the same name. The command is the release's own file run by an absolute launcher,
 * in a directory of the release, with the deployment's environment file and the release identity.
 */
export const SystemdScheduleBindingSchema = z
  .strictObject({
    unit: ServiceUnitSchema,
    launcher: z.string().startsWith('/').optional(),
    launcherArgs: z.array(z.string()).default([]),
    entrypoint: RelativePathSchema,
    args: z.array(z.string()).default([]),
    cwd: RelativePathSchema.default('.'),
    user: AccountSchema,
    /** OS group the scheduled unit runs under; defaults to `user` when omitted. */
    group: AccountSchema.optional(),
    memoryMb: z.number().int().min(16).max(1_048_576),
    cpuPercent: z.number().int().min(1).max(10_000),
    /** The managed application's policy, the one its continuous roles run under; absent for a raw binding. */
    policy: SystemdManagedPolicySchema.optional(),
    /**
     * The journal namespace a run writes into: the one the application's first role installs, so a run's
     * output is kept and rotated by the application's log lifecycle. Absent, the system journal.
     */
    logNamespace: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    /**
     * Node-owned sockets a run reaches, by capability name: the application's, resolved against the
     * node's grants as a role's are, so a run is refused by the same missing grant its roles are.
     */
    nodeSockets: z.array(NodeSocketCapabilitySchema).default([]),
    /** Node-owned directories a run may write, by capability name, resolved as a role's are. */
    nodeDirectories: z.array(NodeDirectoryCapabilitySchema).default([]),
    run: SystemdScheduledRunSchema,
  })
  .transform((value) => ({
    ...value,
    group: value.group ?? value.user,
  }));
export type SystemdScheduleBinding = z.infer<typeof SystemdScheduleBindingSchema>;
export type SystemdScheduleBindingInput = z.input<typeof SystemdScheduleBindingSchema>;

/** The timer of a scheduled role's service: the same name, `.timer`. */
export function systemdTimerOf(unit: string): string {
  return `${unit.slice(0, -'.service'.length)}.timer`;
}
